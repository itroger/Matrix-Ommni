import { resolve } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import type {
  FormRequest,
  SendMessageRequest,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import {
  expandUserPath,
  type CoreConfig,
  type ModelRouter,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import {
  ensureDirectCloudProviderConfig as ensureDirectDeepSeekProvider,
  ensureLocalMLXProviderConfig as ensureLocalMlxProvider,
  ensureLocalVlmProviderConfig as ensureLocalVlmProvider,
} from "./opencode-provider-config.ts";
import {
  cancelOpencodeForm,
  listOpencodeForms,
  replyOpencodeForm,
} from "./opencode-forms.ts";
import {
  removeRemoteSession as removeOpencodeRemoteSession,
  revertRemoteToUserTurnCount as revertOpencodeRemoteSession,
  syncSessionTitle as syncOpencodeSessionTitle,
} from "./opencode-session-sync.ts";
import { runOpenCodeTurn, type OpenCodePromptFile } from "./opencode-turn-runner.ts";

export interface OpenCodeEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  /** Manages the `mlx_vlm.server` weights when MLX_VLM_MODEL is selected. */
  vlmModels: LocalMlxVlmManager;
  store: PgVectorStore;
  approvalGate: ApprovalGate;
  memoryBridge: MemoryBridge;
  bus: SSEEventBus;
}

/**
 * Code Mode Engine powered by OpenCode 2.x (`@opencode/client`).
 *
 * - Connects to a local OpenCode 2.x Serve (`OPENCODE_SERVER_URL`, default `:4096`) via `@opencode/client`
 *   for session/message APIs, tool execution, live diffs, and permission handshakes.
 * - Bridges OpenCode 2.x SSE events (`session.text.*`, `session.reasoning.*`, `session.tool.*`,
 *   `permission.requested`, `session.usage.*`, `session.execution.*`) onto the Matrix SSE bus.
 * - This is the only Code mode execution path: if OpenCode Serve is offline, the turn fails
 *   with an explicit error instead of falling back to a built-in `streamText` engine.
 *
 * The heavy lifting lives in sibling modules: provider registration
 * (`opencode-provider-config.ts`), form bridging (`opencode-forms.ts`), remote
 * session lifecycle (`opencode-session-sync.ts`), and the SSE turn runner
 * (`opencode-turn-runner.ts`). This class stays the public facade.
 */
/** Max remote OpenCode sessions tracked in the engine's ensured-session cache. */
const ENSURED_SESSIONS_LIMIT = 256;

export class OpenCodeV2Engine {
  private readonly deps: OpenCodeEngineDeps;
  private readonly configuredClient: OpenCodeClient;
  private readonly configuredUrl: string;
  private opencodeClient: OpenCodeClient;
  private discoveredUrl: string | null = null;
  private cloudProviderSynced = false;
  private mlxProviderSynced = false;
  private vlmProviderSynced = false;
  private readonly ensuredSessions = new Map<string, { workspacePath: string; modelKey?: string }>();

  /**
   * LRU touch for the remote-session cache: re-insertion moves the key to the
   * back, and the oldest entry is evicted at the cap so a long-running server
   * cannot accumulate one entry per remote session ever created.
   */
  private touchEnsuredSession(remoteId: string, state: { workspacePath: string; modelKey?: string }): void {
    this.ensuredSessions.delete(remoteId);
    this.ensuredSessions.set(remoteId, state);
    while (this.ensuredSessions.size > ENSURED_SESSIONS_LIMIT) {
      const oldest = this.ensuredSessions.keys().next().value;
      if (oldest === undefined) break;
      this.ensuredSessions.delete(oldest);
    }
  }

  constructor(deps: OpenCodeEngineDeps) {
    this.deps = deps;
    this.configuredUrl = deps.config.OPENCODE_SERVER_URL.replace(/\/+$/, "");
    this.configuredClient = OpenCode.make({ baseUrl: this.configuredUrl });
    this.opencodeClient = this.configuredClient;
  }

  /**
   * Resolves the OpenCode client. An explicitly configured `OPENCODE_SERVER_URL`
   * always wins when reachable, so local Code Mode cannot silently attach to an
   * unrelated auto-discovered OpenCode instance. `Service.discover()` is only a
   * fallback when the configured server is unavailable.
   */
  private async resolveClient(): Promise<OpenCodeClient> {
    try {
      await this.configuredClient.server.info({ signal: AbortSignal.timeout(800) });
      if (this.discoveredUrl !== this.configuredUrl) {
        this.opencodeClient = this.configuredClient;
        this.discoveredUrl = this.configuredUrl;
      }
      return this.opencodeClient;
    } catch {
      // Fall through to service discovery
    }

    try {
      const endpoint = await Service.discover();
      if (endpoint?.url) {
        if (this.discoveredUrl !== endpoint.url) {
          this.opencodeClient = OpenCode.make({
            baseUrl: endpoint.url.replace(/\/+$/, ""),
            headers: Service.headers(endpoint),
          });
          this.discoveredUrl = endpoint.url;
        }
        return this.opencodeClient;
      }
    } catch {
      // Fall back to configured OPENCODE_SERVER_URL
    }
    return this.opencodeClient;
  }

  /**
   * Ensures the local MLX provider entry is registered in OpenCode's config.
   * Cached after the first successful write.
   */
  private async ensureLocalMLXProviderConfig(): Promise<boolean> {
    if (this.mlxProviderSynced) return true;
    const ok = await ensureLocalMlxProvider(this.deps.config);
    if (ok) this.mlxProviderSynced = true;
    return ok;
  }

  /**
   * Ensures the local VLM provider entry (`mlx-vlm-local`, :8083) is
   * registered in OpenCode's config. Cached after the first successful write.
   */
  private async ensureLocalVlmProviderConfig(): Promise<boolean> {
    if (this.vlmProviderSynced) return true;
    const ok = await ensureLocalVlmProvider(this.deps.config);
    if (ok) this.vlmProviderSynced = true;
    return ok;
  }

  /**
   * Ensures the direct DeepSeek cloud provider entry is registered in
   * OpenCode's config. Cached after the first successful write.
   */
  private async ensureDirectCloudProviderConfig(): Promise<boolean> {
    if (this.cloudProviderSynced) return true;
    const ok = await ensureDirectDeepSeekProvider(this.deps.config);
    if (ok) this.cloudProviderSynced = true;
    return ok;
  }

  async checkHealth(): Promise<{ ok: boolean; version?: string; url?: string; error?: string }> {
    try {
      const client = await this.resolveClient();
      const info = await client.server.info({
        signal: AbortSignal.timeout(1500),
      });
      return {
        ok: true,
        version: info.version,
        url: this.discoveredUrl ?? this.deps.config.OPENCODE_SERVER_URL,
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async handleMessage(
    session: Session,
    input: SendMessageRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const workspacePath =
      session.workspacePath ?? resolve(expandUserPath(this.deps.config.OPENCODE_DEFAULT_WORKSPACE));
    const tier = input.modelTier ?? session.modelTier;
    const resolved = this.deps.modelRouter.resolve(
      tier,
      "code",
      input.localModelId,
    );

    // Matrix memory/editor context is delivered as an OpenCode synthetic
    // message so it never pollutes the user's prompt/history.
    const memoryContext = await this.deps.memoryBridge.getPromptContext(session.id, "code");
    const editorContext = input.context?.activeFilePath
      ? `[Editor Context] File: ${input.context.activeFilePath}${
          input.context.cursorLine ? `:${input.context.cursorLine}` : ""
        }`
      : "";
    const contextPreamble = [memoryContext, editorContext].filter(Boolean).join("\n\n");
    const promptFiles: OpenCodePromptFile[] = [
      ...(contextPreamble
        ? [
            {
              uri: `data:text/markdown;base64,${Buffer.from(contextPreamble, "utf8").toString("base64")}`,
              source: { type: "inline" as const },
              name: "matrix-context.md",
              description: "Matrix memory and editor context",
            },
          ]
        : []),
      ...(input.attachments ?? []).map((attachment) => ({
        uri: `data:${attachment.mime};base64,${attachment.data}`,
        source: { type: "inline" as const },
        name: attachment.name,
        description: "User attachment",
      })),
    ];

    const opencodeHealth = await this.checkHealth();
    if (!opencodeHealth.ok) {
      throw new Error(
        `OpenCode Serve is unavailable at ${
          opencodeHealth.url ?? this.deps.config.OPENCODE_SERVER_URL
        }${opencodeHealth.error ? ` (${opencodeHealth.error})` : ""}. ` +
          "Code mode requires a running OpenCode 2.x server.",
      );
    }

    // OpenCode executes both providers natively via generated config entries.
    if (resolved.isLocal) {
      // A model that backs the VLM channel (MLX_VLM_MODEL) is served by
      // `mlx_vlm.server` (:8083), not the text-only :8080 endpoint.
      if (resolved.provider === "mlx-vlm") {
        await this.ensureLocalVlmProviderConfig();
      } else {
        await this.ensureLocalMLXProviderConfig();
      }
    } else {
      await this.ensureDirectCloudProviderConfig();
    }

    const openCodeModel = resolved.isLocal
      ? resolved.provider === "mlx-vlm"
        ? { providerID: "mlx-vlm-local", id: resolved.modelId }
        : { providerID: "mlx-local", id: resolved.modelId }
      : { providerID: "deepseek-direct", id: resolved.modelId };

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "opencode",
      modelId: resolved.modelId,
    });

    const runOpenCode = async () => {
      // Swap the single MLX server onto the requested weights while holding the
      // queue lock (OpenCode talks to the same local endpoints).
      if (resolved.isLocal) {
        if (resolved.provider === "mlx-vlm") {
          await this.deps.vlmModels.ensureLoaded(resolved.modelId);
        } else {
          await this.deps.localModels.ensureLoaded(resolved.modelId);
        }
      }
      return runOpenCodeTurn(
        {
          config: this.deps.config,
          store: this.deps.store,
          bus: this.deps.bus,
          approvalGate: this.deps.approvalGate,
          resolveClient: () => this.resolveClient(),
          ensuredSessions: {
            get: (remoteId) => this.ensuredSessions.get(remoteId),
            set: (remoteId, state) => this.touchEnsuredSession(remoteId, state),
          },
        },
        session,
        workspacePath,
        input.content,
        assistantMessageId,
        openCodeModel,
        signal,
        promptFiles,
      );
    };

    const result = resolved.isLocal
      ? await this.deps.modelRouter.executeWithGuard(
          resolved,
          `opencode:mlx:${session.id}`,
          runOpenCode,
          { priority: "normal", signal },
        )
      : await runOpenCode();

    // `runOpenCodeTurn` resolves (instead of throwing) after an interrupt, so
    // an aborted turn still reaches this point with a half-finished result.
    // The stop path already owns finalization: `finalize-stopped-turn`
    // persists the live snapshot (skipping entirely for truncate/delete,
    // which set `discardPartialOnStop`) and emits the single
    // `message.completed { interrupted: true }`. Persisting or emitting here
    // too would resurrect discarded output after truncate/delete and send a
    // duplicate `message.completed` — so an aborted turn returns silently.
    if (signal?.aborted) return;

    const liveSnap = this.deps.bus.getActiveStream(session.id);
    const parts = result.parts ?? [];
    const authoritative = result.authoritative;
    // The authoritative message wins. Only fall back to the live snapshot when
    // OpenCode could not be queried, so a dropped `.ended` event can never
    // replace a fully streamed answer with an empty body.
    const fullText =
      result.text.trim().length > 0
        ? result.text
        : authoritative
          ? ""
          : (liveSnap?.content ?? "");
    const reasoningText = result.reasoning || liveSnap?.reasoning || "";
    const toolParts = parts.filter(
      (part): part is Extract<TranscriptPart, { kind: "tool" }> => part.kind === "tool",
    );
    const legacyTools = toolParts.map((part) => ({
      callId: part.callId,
      engine: "opencode" as const,
      toolName: part.toolName,
      args: part.args,
      status: part.status,
      ...(part.result !== undefined ? { result: part.result } : {}),
      startedAt: part.startedAt,
      ...(part.completedAt ? { completedAt: part.completedAt } : {}),
    }));
    const hasAnyContent =
      parts.length > 0 ||
      fullText.trim().length > 0 ||
      reasoningText.trim().length > 0 ||
      toolParts.length > 0 ||
      Boolean(result.error);
    const hasTextPart = parts.some((part) => part.kind === "text");

    if (hasAnyContent) {
      await this.deps.store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        mode: "code",
        platform: input.platform,
        content: fullText,
        metadata: {
          engine: "opencode",
          workspacePath,
          opencodeServerUsed: true,
          modelId: resolved.modelId,
          opencodeVersion: opencodeHealth.version ?? "2.x",
          ...(parts.length ? { parts, partsVersion: 1 } : {}),
          ...(result.finish ? { finish: result.finish } : {}),
          ...(result.error ? { error: result.error } : {}),
          ...(result.interrupted ? { interrupted: true } : {}),
          ...(!hasTextPart && !result.error && !result.interrupted && parts.length
            ? { noText: true }
            : {}),
          ...(reasoningText ? { reasoning: reasoningText } : {}),
          ...(legacyTools.length
            ? { tools: legacyTools }
            : liveSnap?.tools.length
              ? { tools: liveSnap.tools }
              : {}),
          ...(liveSnap?.diffs.length ? { diffs: liveSnap.diffs } : {}),
          ...(result.usage ? { usage: result.usage } : {}),
        },
      });
    }

    this.deps.bus.emit(session.id, "message.completed", {
      messageId: assistantMessageId,
      content: fullText,
      engine: "opencode",
      modelId: resolved.modelId,
      ...(parts.length ? { parts } : {}),
      ...(result.finish ? { finish: result.finish } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.interrupted ? { interrupted: true } : {}),
      ...(reasoningText ? { reasoning: reasoningText } : {}),
      ...(result.usage ? { usage: result.usage } : {}),
    });
  }

  /**
   * Mirrors a Matrix truncate/recall/regenerate onto the OpenCode session.
   *
   * `keepUserTurns` is the number of user turns that remain after truncation.
   * The first removed user message is staged+committed via OpenCode's revert
   * API, so the model no longer sees messages the UI has withdrawn.
   */
  async revertRemoteToUserTurnCount(
    session: Session,
    keepUserTurns: number,
    restoreFiles = this.deps.config.OPENCODE_REVERT_FILES,
  ): Promise<{ reverted: boolean; error?: string }> {
    if (session.mode !== "code" || !session.opencodeSessionId) {
      return { reverted: false };
    }

    try {
      const client = await this.resolveClient();
      return await revertOpencodeRemoteSession(
        client,
        session.opencodeSessionId,
        keepUserTurns,
        restoreFiles,
      );
    } catch (err) {
      return {
        reverted: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listForms(session: Session): Promise<FormRequest[]> {
    if (session.mode !== "code" || !session.opencodeSessionId) return [];
    try {
      const client = await this.resolveClient();
      return await listOpencodeForms(client, session.opencodeSessionId);
    } catch {
      return [];
    }
  }

  async replyForm(
    session: Session,
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    if (session.mode !== "code" || !session.opencodeSessionId) return;
    const client = await this.resolveClient();
    await replyOpencodeForm(client, session.opencodeSessionId, formId, answer);
  }

  async cancelForm(session: Session, formId: string, message?: string): Promise<void> {
    if (session.mode !== "code" || !session.opencodeSessionId) return;
    const client = await this.resolveClient();
    await cancelOpencodeForm(client, session.opencodeSessionId, formId, message);
  }

  /** Lists MCP servers registered inside OpenCode (Code mode's real tool source). */  async listMcpServers(
    workspacePath?: string,
  ): Promise<Array<{ name: string; title?: string; status: string }>> {
    try {
      const client = await this.resolveClient();
      const result = await client.mcp.list(
        workspacePath ? { location: { directory: workspacePath } } : {},
      );
      return result.data.map((server) => ({
        name: server.name,
        ...(server.title ? { title: server.title } : {}),
        status: server.status.status,
      }));
    } catch {
      return [];
    }
  }

  /** Best-effort title sync so OpenCode TUI/history matches Matrix. */
  async syncSessionTitle(session: Session, title: string): Promise<void> {
    if (session.mode !== "code" || !session.opencodeSessionId) return;
    try {
      const client = await this.resolveClient();
      await syncOpencodeSessionTitle(client, session.opencodeSessionId, title);
    } catch {
      // Non-fatal: Matrix remains the source of truth for its own history.
    }
  }

  /** Best-effort removal of the matching OpenCode session when Matrix deletes one. */
  async removeRemoteSession(session: Session): Promise<void> {
    if (session.mode !== "code" || !session.opencodeSessionId) return;
    try {
      const client = await this.resolveClient();
      await removeOpencodeRemoteSession(client, session.opencodeSessionId);
    } catch {
      // Best-effort: the Matrix session is already gone; a stale remote session
      // must not block deletion.
    }
  }
}
