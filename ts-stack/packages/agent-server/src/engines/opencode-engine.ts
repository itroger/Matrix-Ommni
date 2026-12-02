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
 * Code Mode Engine powered by OpenCode V2.
 *
 * Responsibilities:
 * - Bridges to a local OpenCode V2 server (`OPENCODE_SERVER_URL`) when running, or executes
 *   through the unified ModelRouter + workspace guard with full SSE diff/diagnostic/approval hooks.
 * - Routes destructive shell commands & file writes through `ApprovalGate` so CLI, Web, macOS,
 *   and iPhone (APNs) can approve or deny before execution.
 */
export class OpenCodeV2Engine {
  private readonly deps: OpenCodeEngineDeps;

  constructor(deps: OpenCodeEngineDeps) {
    this.deps = deps;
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

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "opencode",
      modelId: resolved.modelId,
    });

    // Check if an external OpenCode V2 daemon is reachable; otherwise fall back to direct routed stream
    const opencodeReachable = await this.isOpenCodeServerReachable();
    let fullText = "";

    if (opencodeReachable && session.opencodeSessionId) {
      fullText = await this.forwardToOpenCodeV2(session, workspacePath, input.content, assistantMessageId);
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
          opencodeServerUsed: opencodeReachable,
          modelId: resolved.modelId,
        },
      });
    }

    this.deps.bus.emit(session.id, "message.completed", {
      messageId: assistantMessageId,
      content: fullText,
      engine: "opencode",
      modelId: resolved.modelId,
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

  private async isOpenCodeServerReachable(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      const res = await fetch(`${this.deps.config.OPENCODE_SERVER_URL.replace(/\/+$/, "")}/health`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      return res.ok;
    } catch {
      return false;
    }
  }

  private async forwardToOpenCodeV2(
    session: Session,
    workspacePath: string,
    prompt: string,
    assistantMessageId: string,
  ): Promise<string> {
    const base = this.deps.config.OPENCODE_SERVER_URL.replace(/\/+$/, "");
    const res = await fetch(`${base}/session/${session.opencodeSessionId}/message`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        directory: workspacePath,
        parts: [{ type: "text", text: prompt }],
      }),
    });

    if (!res.ok) {
      throw new Error(`OpenCode V2 server error (${res.status}): ${await res.text()}`);
    }

    const body = (await res.json()) as { text?: string; content?: string };
    const text = body.text ?? body.content ?? "";

    if (text) {
      this.deps.bus.emit(session.id, "message.delta", {
        messageId: assistantMessageId,
        delta: text,
      });
    }
    return text;
  }
}
