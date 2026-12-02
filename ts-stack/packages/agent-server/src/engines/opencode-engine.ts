import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { streamText } from "ai";
import type { ApprovalRiskLevel, CodeDiffPayload, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import {
  sanitizeConversationHistory,
  type CoreConfig,
  type ModelRouter,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";

export interface OpenCodeEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  store: PgVectorStore;
  approvalGate: ApprovalGate;
  memoryBridge: MemoryBridge;
  bus: SSEEventBus;
}

/**
 * Code Mode Engine powered by OpenCode 2.x (`@opencode/client`).
 *
 * - Connects to a local OpenCode 2.x Serve (`OPENCODE_SERVER_URL`, default `:4096`) via `@opencode/client`
 *   for workspace indexing, LSP diagnostics, tool execution, live diffs, and permission handshakes.
 * - Bridges OpenCode 2.x SSE events (`session.text.delta`, `session.reasoning.delta`, `session.tool.*`,
 *   `permission.requested`, `session.execution.*`) directly onto the Matrix Agent global SSE bus.
 * - Falls back cleanly to `ModelRouter` (local MLX Gemma 4 26B / Claude) when OpenCode Serve is offline.
 */
export class OpenCodeV2Engine {
  private readonly deps: OpenCodeEngineDeps;
  private readonly opencodeClient: OpenCodeClient;
  private readonly ensuredSessions = new Set<string>();

  constructor(deps: OpenCodeEngineDeps) {
    this.deps = deps;
    this.opencodeClient = OpenCode.make({
      baseUrl: deps.config.OPENCODE_SERVER_URL.replace(/\/+$/, ""),
    });
  }

  async checkHealth(): Promise<{ ok: boolean; version?: string; error?: string }> {
    try {
      const info = await this.opencodeClient.server.info({
        signal: AbortSignal.timeout(1000),
      });
      return { ok: true, version: info.version };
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
    const resolved = this.deps.modelRouter.resolve(tier, "code");
    const memoryContext = await this.deps.memoryBridge.getPromptContext(session.id, "code");
    const history = await this.deps.store.listMessages(session.id, 30);

    const systemPrompt = [
      "You are Matrix Agent in Code Mode (powered by OpenCode V2).",
      `Active Workspace: ${workspacePath}`,
      "Focus on precise codebase navigation, LSP diagnostics, minimal diffs, and safe terminal commands.",
      memoryContext,
      input.context?.activeFilePath
        ? `[Editor Context] File: ${input.context.activeFilePath}${
            input.context.cursorLine ? `:${input.context.cursorLine}` : ""
          }`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const opencodeHealth = await this.checkHealth();
    const useOpenCodeV2 = opencodeHealth.ok && Boolean(session.opencodeSessionId);

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "opencode",
      modelId: useOpenCodeV2 ? `opencode-v2 (${opencodeHealth.version ?? "2.x"})` : resolved.modelId,
    });

    let fullText = "";

    if (useOpenCodeV2 && session.opencodeSessionId) {
      fullText = await this.runViaOpenCodeV2Client(
        session,
        session.opencodeSessionId,
        workspacePath,
        input.content,
        assistantMessageId,
        signal,
      );
    } else {
      await this.deps.modelRouter.executeWithGuard(
        resolved,
        `opencode:code:${session.id}`,
        async () => {
          let streamError: unknown = null;
          const timeoutSignal = AbortSignal.timeout(this.deps.config.MLX_TIMEOUT_MS);
          const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          const sanitizedMessages = sanitizeConversationHistory(history);

          const result = streamText({
            model: resolved.model,
            system: systemPrompt,
            messages: sanitizedMessages,
            maxTokens: this.deps.config.MLX_MAX_TOKENS,
            maxRetries: resolved.isLocal ? 0 : 2,
            abortSignal: combinedSignal,
            onError({ error }) {
              if (!signal?.aborted) {
                streamError = error;
              }
            },
          });

          try {
            for await (const part of result.fullStream) {
              if (signal?.aborted) break;
              if (part.type === "text-delta") {
                fullText += part.textDelta;
                this.deps.bus.emit(session.id, "message.delta", {
                  messageId: assistantMessageId,
                  delta: part.textDelta,
                });
              } else if (part.type === "reasoning") {
                this.deps.bus.emit(session.id, "message.delta", {
                  messageId: assistantMessageId,
                  delta: "",
                  reasoningDelta: part.textDelta,
                });
              } else if (part.type === "error") {
                if (!signal?.aborted) {
                  streamError = part.error;
                }
                break;
              }
            }
          } catch (err) {
            if (!signal?.aborted) {
              streamError = err;
            }
          }

          if (streamError && !signal?.aborted) {
            throw streamError instanceof Error ? streamError : new Error(String(streamError));
          }
        },
        { priority: "high" },
      );
    }

    if (fullText.trim().length > 0) {
      await this.deps.store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        mode: "code",
        platform: input.platform,
        content: fullText,
        metadata: {
          engine: "opencode",
          workspacePath,
          opencodeServerUsed: useOpenCodeV2,
          modelId: useOpenCodeV2 ? `opencode-v2 (${opencodeHealth.version ?? "2.x"})` : resolved.modelId,
        },
      });
    }

    this.deps.bus.emit(session.id, "message.completed", {
      messageId: assistantMessageId,
      content: fullText,
      engine: "opencode",
      modelId: useOpenCodeV2 ? `opencode-v2 (${opencodeHealth.version ?? "2.x"})` : resolved.modelId,
    });
  }

  /**
   * Emits a structured diff event for Web Monaco DiffEditor / CLI / Apple clients
   * and gates disk write behind `ApprovalGate`.
   */
  async proposeAndApplyPatch(
    sessionId: string,
    diff: CodeDiffPayload,
    riskLevel: ApprovalRiskLevel = "medium",
  ): Promise<{ applied: boolean }> {
    this.deps.bus.emit(sessionId, "code.diff", diff);

    const { approved } = await this.deps.approvalGate.requireApproval({
      sessionId,
      engine: "opencode",
      toolName: "opencode.file.patch",
      riskLevel,
      summary: `Apply patch to ${diff.filePath}`,
      payload: {
        filePath: diff.filePath,
        unifiedDiff: diff.unifiedDiff,
      },
    });

    if (!approved) {
      return { applied: false };
    }

    await Bun.write(diff.filePath, diff.modifiedContent);
    return { applied: true };
  }

  /**
   * Executes a workspace shell command gated by `ApprovalGate`.
   */
  async runWorkspaceCommand(
    sessionId: string,
    workspacePath: string,
    command: string[],
    riskLevel: ApprovalRiskLevel = "high",
  ): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
    const callId = crypto.randomUUID();
    this.deps.bus.emit(sessionId, "tool.call", {
      callId,
      engine: "opencode",
      toolName: "opencode.shell.exec",
      args: { workspacePath, command },
    });

    const { approved } = await this.deps.approvalGate.requireApproval({
      sessionId,
      engine: "opencode",
      toolName: "opencode.shell.exec",
      riskLevel,
      summary: `Run command in ${workspacePath}: ${command.join(" ")}`,
      payload: { workspacePath, command },
    });

    if (!approved) {
      const denied = { ok: false, stdout: "", stderr: "Denied by user approval policy", exitCode: -1 };
      this.deps.bus.emit(sessionId, "tool.result", {
        callId,
        engine: "opencode",
        toolName: "opencode.shell.exec",
        ok: false,
        result: denied,
      });
      return denied;
    }

    const proc = Bun.spawn(command, {
      cwd: workspacePath,
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const outcome = { ok: exitCode === 0, stdout, stderr, exitCode };
    this.deps.bus.emit(sessionId, "tool.result", {
      callId,
      engine: "opencode",
      toolName: "opencode.shell.exec",
      ok: outcome.ok,
      result: outcome,
    });
    return outcome;
  }

  private async ensureRemoteSession(
    opencodeSessionId: string,
    title: string,
    workspacePath: string,
  ): Promise<void> {
    if (this.ensuredSessions.has(opencodeSessionId)) return;
    try {
      await this.opencodeClient.session.get({ sessionID: opencodeSessionId });
    } catch {
      await this.opencodeClient.session.create({
        id: opencodeSessionId,
        title,
        location: { directory: workspacePath },
      });
    }
    this.ensuredSessions.add(opencodeSessionId);
  }

  /**
   * Executes a turn against OpenCode 2.x Serve using `@opencode/client`:
   * subscribes to the V2 SSE event stream, submits the prompt, bridges tools/diffs/permissions,
   * and supports `signal` interruption via `session.interrupt()`.
   */
  private async runViaOpenCodeV2Client(
    session: Session,
    opencodeSessionId: string,
    workspacePath: string,
    prompt: string,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<string> {
    await this.ensureRemoteSession(opencodeSessionId, session.title, workspacePath);

    const streamController = new AbortController();
    const onParentAbort = () => {
      void this.opencodeClient.session.interrupt({ sessionID: opencodeSessionId }).catch(() => {});
      streamController.abort();
    };
    signal?.addEventListener("abort", onParentAbort, { once: true });

    let fullText = "";
    const events = this.opencodeClient.event.subscribe({
      signal: streamController.signal,
    });

    try {
      // Submit prompt once event subscription is initialized
      const promptPromise = this.opencodeClient.session.prompt({
        sessionID: opencodeSessionId,
        text: prompt,
      });

      for await (const rawEvent of events) {
        const evt = rawEvent as { type?: string; data?: Record<string, unknown> };
        const data = evt.data ?? {};
        if (data.sessionID && data.sessionID !== opencodeSessionId) continue;

        switch (evt.type) {
          case "session.text.delta": {
            const delta = typeof data.delta === "string" ? data.delta : "";
            if (delta) {
              fullText += delta;
              this.deps.bus.emit(session.id, "message.delta", {
                messageId: assistantMessageId,
                delta,
              });
            }
            break;
          }

          case "session.reasoning.delta": {
            const reasoningDelta = typeof data.delta === "string" ? data.delta : "";
            if (reasoningDelta) {
              this.deps.bus.emit(session.id, "message.delta", {
                messageId: assistantMessageId,
                delta: "",
                reasoningDelta,
              });
            }
            break;
          }

          case "session.tool.called": {
            this.deps.bus.emit(session.id, "tool.call", {
              callId: String(data.id ?? crypto.randomUUID()),
              engine: "opencode",
              toolName: String(data.name ?? "tool"),
              args: (data.input as Record<string, unknown>) ?? {},
            });
            break;
          }

          case "session.tool.success":
          case "session.tool.error": {
            this.deps.bus.emit(session.id, "tool.result", {
              callId: String(data.id ?? ""),
              engine: "opencode",
              toolName: String(data.name ?? "tool"),
              ok: evt.type === "session.tool.success",
              result: data.content ?? data.error ?? null,
            });
            break;
          }

          case "permission.requested": {
            const requestID = String(data.id ?? "");
            if (requestID) {
              void this.deps.approvalGate
                .requireApproval({
                  sessionId: session.id,
                  engine: "opencode",
                  toolName: String(data.action ?? "opencode.permission"),
                  riskLevel: "high",
                  summary: String(data.message ?? `OpenCode permission: ${String(data.action ?? "action")}`),
                  payload: data,
                })
                .then(({ approved }) =>
                  this.opencodeClient.permission.reply({
                    sessionID: opencodeSessionId,
                    requestID,
                    decision: approved ? "once" : "reject",
                  }),
                )
                .catch(() => {});
            }
            break;
          }

          case "session.execution.succeeded":
          case "session.execution.interrupted": {
            streamController.abort();
            break;
          }

          case "session.execution.failed": {
            streamController.abort();
            throw new Error(String(data.message ?? "OpenCode V2 execution failed"));
          }

          default:
            break;
        }
      }

      await promptPromise;

      // Sync any workspace file diffs produced by OpenCode V2 onto the SSE bus
      const diffs = await this.opencodeClient.session
        .diff({ sessionID: opencodeSessionId })
        .catch(() => []);
      for (const fileDiff of diffs) {
        if (!fileDiff.patch) continue;
        this.deps.bus.emit(session.id, "code.diff", {
          filePath: fileDiff.file,
          originalContent: "",
          modifiedContent: "",
          unifiedDiff: fileDiff.patch,
        });
      }
    } catch (err) {
      if (!signal?.aborted && !streamController.signal.aborted) {
        throw err;
      }
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
      streamController.abort();
    }

    return fullText;
  }
}
