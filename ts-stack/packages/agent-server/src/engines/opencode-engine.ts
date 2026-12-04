import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import type {
  ApprovalRiskLevel,
  FormRequest,
  SendMessageRequest,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import {
  type CoreConfig,
  type ModelRouter,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { LocalMlxModelManager } from "../mlx/model-manager.ts";
import { StreamPartAccumulator } from "./stream-part-accumulator.ts";
import { reconcileTurn } from "./opencode-parts.ts";
import {
  extractModelMetadata,
  toOpencodeCapabilities,
} from "./model-metadata.ts";

export interface OpenCodeEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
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
 */
export class OpenCodeV2Engine {
  private readonly deps: OpenCodeEngineDeps;
  private readonly configuredClient: OpenCodeClient;
  private readonly configuredUrl: string;
  private opencodeClient: OpenCodeClient;
  private discoveredUrl: string | null = null;
  private cloudProviderSynced = false;
  private mlxProviderSynced = false;
  private readonly ensuredSessions = new Map<string, { workspacePath: string; modelKey?: string }>();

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
   * Merges a provider entry into `~/.config/opencode/opencode.json` so OpenCode
   * 2.x can execute the models Matrix resolves (local MLX or direct DeepSeek).
   */
  private writeOpencodeProvider(
    providerId: string,
    providerConfig: Record<string, unknown>,
  ): boolean {
    try {
      const configDir = join(homedir(), ".config", "opencode");
      const configPath = join(configDir, "opencode.json");
      mkdirSync(configDir, { recursive: true });

      let existing: Record<string, unknown> = {};
      if (existsSync(configPath)) {
        try {
          existing = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
        } catch {
          existing = {};
        }
      }

      const providers =
        (existing.providers && typeof existing.providers === "object"
          ? (existing.providers as Record<string, unknown>)
          : {}) ?? {};

      providers[providerId] = providerConfig;
      const nextConfig = { ...existing, providers };
      writeFileSync(configPath, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");
      return true;
    } catch {
      // Non-fatal: OpenCode may already have the provider configured externally.
      return false;
    }
  }

  /**
   * Reads the provider's OpenAI-compatible `/models` catalog. Providers are not
   * required to expose limits/modalities, so failures are non-fatal and callers
   * fall back to the configured defaults.
   */
  private async fetchProviderModelCatalog(
    baseUrl: string,
    apiKey?: string,
  ): Promise<unknown | null> {
    try {
      const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as unknown;
    } catch {
      return null;
    }
  }

  /**
   * Ensures `~/.config/opencode/opencode.json` registers the local MLX OpenAI-compatible
   * provider (`mlx-local`) so OpenCode 2.4.4 can execute local Apple Silicon models natively.
   */
  private async ensureLocalMLXProviderConfig(): Promise<boolean> {
    if (this.mlxProviderSynced) return true;

    const catalog = await this.fetchProviderModelCatalog(this.deps.config.MLX_BASE_URL, "local");
    const modelsRecord: Record<string, unknown> = {};
    for (const modelId of this.deps.config.MLX_MODELS) {
      const metadata = catalog ? extractModelMetadata(catalog, modelId) : null;
      modelsRecord[modelId] = {
        name: modelId.split("/").pop() ?? modelId,
        capabilities: toOpencodeCapabilities(metadata),
        limit: {
          context: metadata?.contextWindow ?? this.deps.config.MLX_CONTEXT_WINDOW,
          output: metadata?.maxOutputTokens ?? this.deps.config.MLX_MAX_TOKENS,
        },
      };
    }

    const ok = this.writeOpencodeProvider("mlx-local", {
      name: "Local MLX (Apple Silicon)",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: this.deps.config.MLX_BASE_URL.replace(/\/+$/, ""),
        apiKey: "local",
      },
      models: modelsRecord,
    });
    if (ok) this.mlxProviderSynced = true;
    return ok;
  }

  /**
   * Registers the direct DeepSeek OpenAI-compatible provider (`deepseek-direct`)
   * so Code mode reaches `https://api.deepseek.com/v1` without the Vercel AI
   * Gateway. OpenCode performs the outbound request, so the API key is stored in
   * its config file; keep `~/.config/opencode/opencode.json` private.
   */
  private async ensureDirectCloudProviderConfig(): Promise<boolean> {
    if (this.cloudProviderSynced) return true;

    const apiKey = this.deps.config.DEEPSEEK_API_KEY?.trim();
    if (!apiKey) return false;

    const modelId = this.deps.config.DEEPSEEK_MODEL;
    const catalog = await this.fetchProviderModelCatalog(
      this.deps.config.DEEPSEEK_BASE_URL,
      apiKey,
    );
    const metadata = catalog ? extractModelMetadata(catalog, modelId) : null;
    const ok = this.writeOpencodeProvider("deepseek-direct", {
      name: "DeepSeek (Direct)",
      package: "@opencode/ai/providers/openai-compatible",
      settings: {
        baseURL: this.deps.config.DEEPSEEK_BASE_URL.replace(/\/+$/, ""),
        apiKey,
      },
      models: {
        [modelId]: {
          name: modelId,
          capabilities: toOpencodeCapabilities(metadata),
          limit: {
            context: metadata?.contextWindow ?? this.deps.config.DEEPSEEK_CONTEXT_WINDOW,
            output: metadata?.maxOutputTokens ?? this.deps.config.DEEPSEEK_MAX_OUTPUT_TOKENS,
          },
        },
      },
    });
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
    const workspacePath = session.workspacePath ?? this.deps.config.OPENCODE_DEFAULT_WORKSPACE;
    const tier = input.modelTier ?? session.modelTier;
    const resolved = this.deps.modelRouter.resolve(tier, "code", input.localModelId);

    // Matrix memory/editor context is delivered as an OpenCode synthetic
    // message so it never pollutes the user's prompt/history.
    const memoryContext = await this.deps.memoryBridge.getPromptContext(session.id, "code");
    const editorContext = input.context?.activeFilePath
      ? `[Editor Context] File: ${input.context.activeFilePath}${
          input.context.cursorLine ? `:${input.context.cursorLine}` : ""
        }`
      : "";
    const contextPreamble = [memoryContext, editorContext].filter(Boolean).join("\n\n");
    const promptFiles: Array<{
      uri: string;
      source: { type: "inline" };
      name?: string;
      description?: string;
    }> = [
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
      await this.ensureLocalMLXProviderConfig();
    } else {
      await this.ensureDirectCloudProviderConfig();
    }

    const openCodeModel =
      resolved.provider === "deepseek"
        ? { providerID: "deepseek-direct", id: resolved.modelId }
        : { providerID: "mlx-local", id: resolved.modelId };

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "opencode",
      modelId: resolved.modelId,
    });

    const runOpenCode = async () => {
      // Swap the single MLX server onto the requested weights while holding the
      // queue lock (OpenCode talks to the same :8080 endpoint).
      if (resolved.isLocal) {
        await this.deps.localModels.ensureLoaded(resolved.modelId);
      }
      return this.runViaOpenCodeV2Client(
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

    const sessionID = session.opencodeSessionId;
    try {
      const client = await this.resolveClient();
      const messages = await client.session.context({ sessionID });
      const userMessages = messages.filter((message) => message.type === "user");
      const keep = Math.max(0, Math.trunc(keepUserTurns));
      const firstRemoved = userMessages[keep];
      if (!firstRemoved) return { reverted: false };

      await client.session.revert.stage({
        sessionID,
        messageID: firstRemoved.id,
        files: restoreFiles,
      });
      await client.session.revert.commit({ sessionID });
      return { reverted: true };
    } catch (err) {
      return {
        reverted: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private mapForm(form: Record<string, unknown>): FormRequest {
    const fields = Array.isArray(form.fields)
      ? (form.fields as FormRequest["fields"])
      : [];
    return {
      id: String(form.id ?? crypto.randomUUID()),
      sessionId: String(form.sessionID ?? ""),
      title: String(form.title ?? "Question"),
      fields,
    };
  }

  async listForms(session: Session): Promise<FormRequest[]> {
    if (session.mode !== "code" || !session.opencodeSessionId) return [];
    try {
      const client = await this.resolveClient();
      const forms = await client.session.form.list({
        sessionID: session.opencodeSessionId,
      });
      return forms.map((form) => this.mapForm(form as unknown as Record<string, unknown>));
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
    await client.session.form.reply({
      sessionID: session.opencodeSessionId,
      formID: formId,
      answer,
    });
  }

  async cancelForm(session: Session, formId: string, message?: string): Promise<void> {
    if (session.mode !== "code" || !session.opencodeSessionId) return;
    const client = await this.resolveClient();
    await client.session.form.cancel({
      sessionID: session.opencodeSessionId,
      formID: formId,
      ...(message ? { message } : {}),
    });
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
      await client.session.update({ sessionID: session.opencodeSessionId, title });
    } catch {
      // Non-fatal: Matrix remains the source of truth for its own history.
    }
  }

  /** Best-effort removal of the matching OpenCode session when Matrix deletes one. */
  async removeRemoteSession(session: Session): Promise<void> {
    if (session.mode !== "code" || !session.opencodeSessionId) return;
    try {
      const client = await this.resolveClient();
      await client.session.remove({ sessionID: session.opencodeSessionId });
    } catch {
      // Best-effort: the Matrix session is already gone; a stale remote session
      // must not block deletion.
    }
  }

  private async ensureRemoteSession(
    client: OpenCodeClient,
    session: Session,
    workspacePath: string,
    model?: { providerID: string; id: string },
  ): Promise<string> {
    const modelKey = model ? `${model.providerID}/${model.id}` : undefined;
    let remoteId =
      session.opencodeSessionId && session.opencodeSessionId.startsWith("ses")
        ? session.opencodeSessionId
        : null;

    const cached = remoteId ? this.ensuredSessions.get(remoteId) : undefined;

    if (!remoteId || !cached) {
      let exists = false;
      if (remoteId) {
        try {
          await client.session.get({ sessionID: remoteId });
          exists = true;
        } catch {
          exists = false;
        }
      }

      if (!exists) {
        const created = await client.session.create({
          title: session.title,
          location: { directory: workspacePath },
          model: model ?? undefined,
        });
        remoteId = created.id;
        await this.deps.store.updateOpenCodeSessionId(session.id, remoteId);
      }

      // A rehydrated remote session (e.g. after restart) must still switch to the
      // requested model, so only trust `modelKey` for newly created sessions.
      this.ensuredSessions.set(remoteId!, {
        workspacePath,
        modelKey: exists ? undefined : modelKey,
      });
    } else if (cached.workspacePath !== workspacePath) {
      await client.session
        .move({
          sessionID: remoteId,
          directory: workspacePath,
        })
        .catch(() => {});
      cached.workspacePath = workspacePath;
    }

    if (model && cached?.modelKey !== modelKey) {
      try {
        await client.session.switchModel({
          sessionID: remoteId!,
          model,
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Failed to switch OpenCode session ${remoteId} to ${model.providerID}/${model.id}: ${detail}`,
        );
      }
      const state = this.ensuredSessions.get(remoteId!);
      if (state) state.modelKey = modelKey;
    }

    return remoteId!;
  }

  /**
   * Executes a turn against OpenCode 2.x Serve using `@opencode/client`:
   * subscribes to the V2 SSE event stream, passes workspace directory & model, submits the prompt,
   * bridges tools/diffs/permissions, and supports `signal` interruption via `session.interrupt()`.
   */
  private async runViaOpenCodeV2Client(
    session: Session,
    workspacePath: string,
    prompt: string,
    assistantMessageId: string,
    model: { providerID: string; id: string },
    signal?: AbortSignal,
    promptFiles?: Array<{
      uri: string;
      source: { type: "inline" };
      name?: string;
      description?: string;
    }>,
  ): Promise<{
    text: string;
    reasoning: string;
    usage?: { promptTokens: number; completionTokens: number };
    interrupted: boolean;
    parts: TranscriptPart[];
    finish?: string;
    error?: { type: string; message: string };
    authoritative: boolean;
  }> {
    const timeoutMs = this.deps.config.OPENCODE_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    let timedOut = false;
    const onTimeout = () => {
      timedOut = true;
    };
    timeoutSignal.addEventListener("abort", onTimeout, { once: true });

    if (combinedSignal.aborted) {
      timeoutSignal.removeEventListener("abort", onTimeout);
      throw new Error("OpenCode turn aborted before start");
    }

    const client = await this.resolveClient();
    const opencodeSessionId = await this.ensureRemoteSession(client, session, workspacePath, model);

    const streamController = new AbortController();
    const onParentAbort = () => {
      void client.session.interrupt({ sessionID: opencodeSessionId }).catch(() => {});
      streamController.abort();
    };
    combinedSignal.addEventListener("abort", onParentAbort, { once: true });

    if (combinedSignal.aborted) {
      void client.session.interrupt({ sessionID: opencodeSessionId }).catch(() => {});
      combinedSignal.removeEventListener("abort", onParentAbort);
      timeoutSignal.removeEventListener("abort", onTimeout);
      throw new Error(
        timedOut
          ? `OpenCode turn timed out after ${timeoutMs}ms`
          : "OpenCode turn aborted before start",
      );
    }

    let executionError: Error | null = null;
    let promptError: unknown = null;
    let interrupted = false;
    let endTimer: ReturnType<typeof setTimeout> | undefined;
    let usage: { promptTokens: number; completionTokens: number } | undefined;
    const assistantMessageIds = new Set<string>();
    let turnStartedAt = Date.now();
    let turnUserMessageId: string | undefined;

    // Give trailing durable events (text/tool .ended/.success) a moment to
    // arrive before closing the subscription.
    const scheduleEnd = (delayMs: number) => {
      if (endTimer) clearTimeout(endTimer);
      endTimer = setTimeout(() => streamController.abort(), delayMs);
    };
    const toolNames = new Map<string, string>();
    const textStream = new StreamPartAccumulator();
    const reasoningStream = new StreamPartAccumulator();
    const startedTextParts = new Set<string>();
    const startedReasoningParts = new Set<string>();
    const endedTextParts = new Set<string>();
    const endedReasoningParts = new Set<string>();
    const liveToolParts = new Map<
      string,
      Extract<TranscriptPart, { kind: "tool" }>
    >();

    const emitPartStarted = (part: TranscriptPart) => {
      this.deps.bus.emit(session.id, "message.part.started", {
        messageId: assistantMessageId,
        part,
      });
    };

    const emitPartUpdated = (part: TranscriptPart) => {
      this.deps.bus.emit(session.id, "message.part.updated", {
        messageId: assistantMessageId,
        part,
      });
    };

    const emitPartDelta = (partId: string, kind: "text" | "reasoning", delta: string) => {
      if (!delta) return;
      this.deps.bus.emit(session.id, "message.part.delta", {
        messageId: assistantMessageId,
        partId,
        kind,
        delta,
      });
    };

    const partKey = (data: Record<string, unknown>): string =>
      `${String(data.assistantMessageID ?? data.messageID ?? "message")}:${Number(
        data.ordinal ?? 0,
      )}`;

    const resolveToolName = (data: Record<string, unknown>): string => {
      const id = String(data.id ?? "");
      const cached = id ? toolNames.get(id) : undefined;
      if (cached) return cached;
      const native = data.native as { name?: unknown } | undefined;
      const name = data.name ?? native?.name;
      return typeof name === "string" && name.length > 0 ? name : "tool";
    };

    // `session.tool.success` returns structured content parts; flatten text
    // parts so clients render plain output instead of a raw JSON array.
    const flattenToolContent = (data: Record<string, unknown>): unknown => {
      const content = data.content;
      if (Array.isArray(content)) {
        const text = content
          .map((part) => {
            if (part && typeof part === "object" && "text" in part) {
              const value = (part as { text?: unknown }).text;
              return typeof value === "string" ? value : "";
            }
            return "";
          })
          .filter(Boolean)
          .join("\n");
        if (text) return text;
        if (content.length === 1 && content[0] && typeof content[0] === "object") {
          return content[0];
        }
      }
      const error = data.error as { message?: unknown } | string | undefined;
      if (typeof error === "string") return error;
      if (error && typeof error.message === "string") return error.message;
      return data.output ?? data.content ?? null;
    };

    const handleEvent = (evt: { type?: string; data?: Record<string, unknown> }) => {
      const data = evt.data ?? {};
      if (data.sessionID && data.sessionID !== opencodeSessionId) return;

      const assistantMessageID =
        typeof data.assistantMessageID === "string"
          ? data.assistantMessageID
          : typeof data.messageID === "string"
            ? data.messageID
            : undefined;
      if (assistantMessageID) assistantMessageIds.add(assistantMessageID);

      switch (evt.type) {
        case "session.text.started": {
          const key = partKey(data);
          textStream.start(key);
          if (!startedTextParts.has(key)) {
            startedTextParts.add(key);
            emitPartStarted({ kind: "text", partId: key, text: "" });
          }
          break;
        }

        case "session.text.delta": {
          const key = partKey(data);
          const delta = typeof data.delta === "string" ? data.delta : "";
          textStream.delta(key, delta);
          if (!endedTextParts.has(key)) emitPartDelta(key, "text", delta);
          break;
        }

        case "session.text.ended": {
          const key = partKey(data);
          const finalText = typeof data.text === "string" ? data.text : "";
          textStream.end(key, finalText);
          endedTextParts.add(key);
          if (finalText) {
            emitPartUpdated({ kind: "text", partId: key, text: finalText });
          }
          break;
        }

        case "session.reasoning.started": {
          const key = partKey(data);
          reasoningStream.start(key);
          if (!startedReasoningParts.has(key)) {
            startedReasoningParts.add(key);
            emitPartStarted({ kind: "reasoning", partId: key, text: "" });
          }
          break;
        }

        case "session.reasoning.delta": {
          const key = partKey(data);
          const delta = typeof data.delta === "string" ? data.delta : "";
          reasoningStream.delta(key, delta);
          if (!endedReasoningParts.has(key)) emitPartDelta(key, "reasoning", delta);
          break;
        }

        case "session.reasoning.ended": {
          const key = partKey(data);
          const finalText = typeof data.text === "string" ? data.text : "";
          reasoningStream.end(key, finalText);
          endedReasoningParts.add(key);
          if (finalText) {
            emitPartUpdated({ kind: "reasoning", partId: key, text: finalText });
          }
          break;
        }

        case "session.tool.input.started": {
          const id = String(data.id ?? "");
          const name = typeof data.name === "string" ? data.name : undefined;
          if (id && name) toolNames.set(id, name);
          if (id) {
            const part: Extract<TranscriptPart, { kind: "tool" }> = {
              kind: "tool",
              partId: id,
              callId: id,
              toolName: name ?? "tool",
              args: {},
              status: "running",
              startedAt: new Date().toISOString(),
            };
            liveToolParts.set(id, part);
            emitPartStarted(part);
          }
          break;
        }

        case "session.tool.called": {
          const callId = String(data.id ?? crypto.randomUUID());
          const previous = liveToolParts.get(callId);
          const part: Extract<TranscriptPart, { kind: "tool" }> = {
            kind: "tool",
            partId: callId,
            callId,
            toolName: resolveToolName(data),
            args: (data.input as Record<string, unknown>) ?? {},
            status: "running",
            startedAt: previous?.startedAt ?? new Date().toISOString(),
          };
          liveToolParts.set(callId, part);
          emitPartUpdated(part);
          break;
        }

        case "session.tool.success":
        case "session.tool.failed":
        case "session.tool.error": {
          const callId = String(data.id ?? "");
          const previous = liveToolParts.get(callId);
          const result = flattenToolContent(data);
          const part: Extract<TranscriptPart, { kind: "tool" }> = {
            kind: "tool",
            partId: callId,
            callId,
            toolName: resolveToolName(data),
            args: previous?.args ?? {},
            status: evt.type === "session.tool.success" ? "success" : "error",
            ...(result !== undefined ? { result } : {}),
            startedAt: previous?.startedAt ?? new Date().toISOString(),
            completedAt: new Date().toISOString(),
          };
          liveToolParts.set(callId, part);
          emitPartUpdated(part);
          if (callId) toolNames.delete(callId);
          break;
        }

        case "form.created": {
          const form = data.form as Record<string, unknown> | undefined;
          if (form) {
            const mapped = this.mapForm(form);
            this.deps.bus.emit(session.id, "form.requested", { form: mapped });
          }
          break;
        }

        case "form.replied":
        case "form.cancelled": {
          const formId = String(data.id ?? "");
          if (formId) {
            this.deps.bus.emit(session.id, "form.resolved", {
              formId,
              status: evt.type === "form.replied" ? "answered" : "cancelled",
            });
          }
          break;
        }

        case "session.usage.updated": {
          const tokens = data.tokens as
            | { input?: unknown; output?: unknown; reasoning?: unknown }
            | undefined;
          const input = Number(tokens?.input ?? 0);
          const output = Number(tokens?.output ?? 0);
          const reasoning = Number(tokens?.reasoning ?? 0);
          if (Number.isFinite(input) && Number.isFinite(output)) {
            usage = {
              promptTokens: Math.max(0, Math.trunc(input)),
              completionTokens: Math.max(0, Math.trunc(output + reasoning)),
            };
          }
          break;
        }

        case "session.execution.succeeded": {
          // Do not abort immediately: durable text.ended/tool.success events
          // may still be in flight. `session.idle` normally shortens this.
          scheduleEnd(1_500);
          break;
        }

        case "session.execution.interrupted": {
          interrupted = true;
          scheduleEnd(500);
          break;
        }

        case "permission.asked":
        case "permission.requested": {
          const requestID = String(data.id ?? "");
          if (requestID) {
            const action = String(data.action ?? "opencode.permission");
            const resources = Array.isArray(data.resources)
              ? data.resources.map(String).join(", ")
              : "";
            const riskLevel: ApprovalRiskLevel =
              /shell|bash|exec|write|edit|patch|delete|remove/i.test(action)
                ? "high"
                : /read|list|grep|glob|search/i.test(action)
                  ? "low"
                  : "medium";
            void this.deps.approvalGate
              .requireApproval({
                sessionId: session.id,
                engine: "opencode",
                toolName: action,
                riskLevel,
                summary: String(
                  data.message ??
                    `OpenCode permission: ${action}${
                      resources ? ` (${resources})` : ""
                    }`,
                ),
                payload: data,
                signal: combinedSignal,
              })
              .then(({ approved, decision }) => {
                if (combinedSignal.aborted) return;
                return client.permission.reply({
                  sessionID: opencodeSessionId,
                  requestID,
                  decision: approved
                    ? decision === "approve_session"
                      ? "always"
                      : "once"
                    : "reject",
                });
              })
              .catch(() => {});
          }
          break;
        }

        case "session.idle": {
          // Idle is the normal end signal; keep a short drain window for any
          // trailing durable events that arrive just after it.
          scheduleEnd(250);
          break;
        }

        case "session.execution.failed": {
          const errObj = data.error as { message?: string; type?: string } | string | undefined;
          const errMsg =
            typeof data.message === "string"
              ? data.message
              : typeof errObj === "string"
                ? errObj
                : typeof errObj?.message === "string"
                  ? errObj.message
                  : "OpenCode V2 execution failed";
          executionError = new Error(errMsg);
          streamController.abort();
          break;
        }

        default:
          break;
      }
    };

    const events = client.event.subscribe({ signal: streamController.signal });
    const iterator = events[Symbol.asyncIterator]();

    const reconcile = async () => {
      try {
        const result = await reconcileTurn({
          client,
          sessionID: opencodeSessionId,
          assistantMessageIds,
          turnStartedAt,
        });
        if (result.authoritative) {
          turnUserMessageId = result.turnUserMessageId;
        }
        return result;
      } catch {
        return null;
      }
    };

    try {
      // The shared event subscription is lazy: it only connects on the first
      // next(). Wait for the connection before submitting the prompt, otherwise
      // the fastest cloud tokens/tool events are emitted before we are listening.
      let readyTimer: ReturnType<typeof setTimeout> | undefined;
      const readyTimeout = new Promise<never>((_, reject) => {
        readyTimer = setTimeout(
          () => reject(new Error("OpenCode event stream did not connect within 10s")),
          10_000,
        );
      });
      let prime: IteratorResult<{ type?: string; data?: Record<string, unknown> }>;
      try {
        prime = (await Promise.race([iterator.next(), readyTimeout])) as IteratorResult<{
          type?: string;
          data?: Record<string, unknown>;
        }>;
      } finally {
        if (readyTimer) clearTimeout(readyTimer);
      }
      if (prime.done) {
        throw new Error("OpenCode event stream closed before connecting");
      }

      turnStartedAt = Date.now();
      const promptPromise = client.session.prompt({
        sessionID: opencodeSessionId,
        text: prompt,
        ...(promptFiles?.length ? { files: promptFiles } : {}),
      });
      void promptPromise.catch((err) => {
        promptError = err;
        streamController.abort();
      });

      while (!streamController.signal.aborted) {
        const next = await iterator.next();
        if (next.done) break;
        handleEvent(next.value as { type?: string; data?: Record<string, unknown> });
      }

      await promptPromise;
      // Wait for OpenCode's agent loop to become idle before reading the final
      // messages; this replaces guesswork about trailing events.
      await client.session.wait({ sessionID: opencodeSessionId }).catch(() => {});
      if (timedOut) throw new Error(`OpenCode turn timed out after ${timeoutMs}ms`);
      if (executionError) throw executionError;

      const reconciled = await reconcile();
      if (reconciled?.authoritative) {
        return {
          text: reconciled.text,
          reasoning: reconciled.reasoning,
          usage: reconciled.usage ?? usage,
          interrupted: interrupted || reconciled.interrupted,
          parts: reconciled.parts,
          ...(reconciled.finish ? { finish: reconciled.finish } : {}),
          ...(reconciled.error ? { error: reconciled.error } : {}),
          authoritative: true,
        };
      }

      return {
        text: textStream.finalText(),
        reasoning: reasoningStream.finalText(),
        usage,
        interrupted,
        parts: [],
        authoritative: false,
      };
    } catch (err) {
      if (executionError) throw executionError;
      if (promptError) throw promptError;
      if (timedOut) throw new Error(`OpenCode turn timed out after ${timeoutMs}ms`);
      if (signal?.aborted) {
        const reconciled = await reconcile();
        if (reconciled?.authoritative) {
          return {
            text: reconciled.text,
            reasoning: reconciled.reasoning,
            usage: reconciled.usage ?? usage,
            interrupted: true,
            parts: reconciled.parts,
            ...(reconciled.finish ? { finish: reconciled.finish } : {}),
            ...(reconciled.error ? { error: reconciled.error } : {}),
            authoritative: true,
          };
        }
        return {
          text: textStream.finalText(),
          reasoning: reasoningStream.finalText(),
          usage,
          interrupted: true,
          parts: [],
          authoritative: false,
        };
      }
      if (!streamController.signal.aborted) throw err;
      const reconciled = await reconcile();
      if (reconciled?.authoritative) {
        return {
          text: reconciled.text,
          reasoning: reconciled.reasoning,
          usage: reconciled.usage ?? usage,
          interrupted: true,
          parts: reconciled.parts,
          ...(reconciled.finish ? { finish: reconciled.finish } : {}),
          ...(reconciled.error ? { error: reconciled.error } : {}),
          authoritative: true,
        };
      }
      return {
        text: textStream.finalText(),
        reasoning: reasoningStream.finalText(),
        usage,
        interrupted: true,
        parts: [],
        authoritative: false,
      };
    } finally {
      // Sync workspace file diffs even when the turn was aborted or failed:
      // OpenCode may already have written files before the interruption.
      const diffs = await client.session
        .diff({
          sessionID: opencodeSessionId,
          ...(turnUserMessageId ? { from: turnUserMessageId } : {}),
        })
        .catch(() => []);
      for (const fileDiff of diffs) {
        if (!fileDiff.patch) continue;
        this.deps.bus.emit(session.id, "code.diff", {
          filePath: fileDiff.file,
          originalContent: "",
          modifiedContent: "",
          unifiedDiff: fileDiff.patch,
          additions: fileDiff.additions,
          deletions: fileDiff.deletions,
          status: fileDiff.status,
          messageId: assistantMessageId,
        });
      }

      if (endTimer) clearTimeout(endTimer);
      combinedSignal.removeEventListener("abort", onParentAbort);
      timeoutSignal.removeEventListener("abort", onTimeout);
      streamController.abort();
    }
  }
}
