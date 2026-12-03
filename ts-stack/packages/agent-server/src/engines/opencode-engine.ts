import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { streamText, tool, type CoreTool } from "ai";
import { z } from "zod";
import type { ApprovalRiskLevel, CodeDiffPayload, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import {
  isSafeReadOnlyShellCommand,
  resolveInsideRoot,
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
  private readonly configuredClient: OpenCodeClient;
  private readonly configuredUrl: string;
  private opencodeClient: OpenCodeClient;
  private discoveredUrl: string | null = null;
  private vercelKeySynced = false;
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
   * Ensures `~/.config/opencode/opencode.json` registers the local MLX OpenAI-compatible
   * provider (`mlx-local`) so OpenCode 2.4.3 can execute local Apple Silicon models natively.
   */
  private ensureLocalMLXProviderConfig(): boolean {
    if (this.mlxProviderSynced) return true;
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

      const modelsRecord: Record<string, unknown> = {};
      for (const modelId of this.deps.config.MLX_MODELS) {
        modelsRecord[modelId] = {
          name: modelId.split("/").pop() ?? modelId,
          capabilities: { tools: true, temperature: true },
          limit: { context: 32768, output: this.deps.config.MLX_MAX_TOKENS },
        };
      }

      providers["mlx-local"] = {
        name: "Local MLX (Apple Silicon)",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: this.deps.config.MLX_BASE_URL.replace(/\/+$/, ""),
          apiKey: "local",
        },
        models: modelsRecord,
      };

      const nextConfig = { ...existing, providers };
      writeFileSync(configPath, JSON.stringify(nextConfig, null, 2) + "\n", "utf8");
      this.mlxProviderSynced = true;
      return true;
    } catch {
      // Non-fatal: OpenCode may already have mlx-local configured externally.
      return false;
    }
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
    // Cloud always prefers OpenCode Serve. Local MLX only uses it when explicitly
    // enabled because it depends on OpenCode loading the generated `mlx-local`
    // provider config; the built-in streamText path is a reliable fallback.
    const localProviderReady =
      !resolved.isLocal ||
      !this.deps.config.OPENCODE_LOCAL_MLX ||
      this.ensureLocalMLXProviderConfig();
    const useOpenCodeV2 =
      opencodeHealth.ok && (!resolved.isLocal || this.deps.config.OPENCODE_LOCAL_MLX) && localProviderReady;

    const openCodeModel =
      resolved.provider === "vercel-ai-gateway"
        ? { providerID: "vercel", id: resolved.modelId }
        : resolved.isLocal
          ? { providerID: "mlx-local", id: resolved.modelId }
          : undefined;

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "opencode",
      // Always report the actual routed model (e.g. deepseek/deepseek-v4.1-flash-1017)
      // instead of the OpenCode wrapper name, so all clients show the same label
      // before and after completion.
      modelId: resolved.modelId,
    });

    let fullText = "";

    if (useOpenCodeV2) {
      const runOpenCode = () =>
        this.runViaOpenCodeV2Client(
          session,
          workspacePath,
          input.content,
          assistantMessageId,
          openCodeModel,
          signal,
        );

      fullText = resolved.isLocal
        ? await this.deps.modelRouter.executeWithGuard(
            resolved,
            `opencode:mlx:${session.id}`,
            runOpenCode,
            { priority: "normal", signal },
          )
        : await runOpenCode();
    } else {
      await this.deps.modelRouter.executeWithGuard(
        resolved,
        `opencode:code:${session.id}`,
        async () => {
          let streamError: unknown = null;
          const timeoutSignal = AbortSignal.timeout(this.deps.config.MLX_TIMEOUT_MS);
          const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
          const sanitizedMessages = sanitizeConversationHistory(history);
          const workspaceTools = this.buildWorkspaceTools(session, workspacePath, combinedSignal);
          const maxTokens = resolved.isLocal
            ? this.deps.config.MLX_MAX_TOKENS
            : Math.max(8192, this.deps.config.MLX_MAX_TOKENS);

          const result = streamText({
            model: resolved.model,
            system: `${systemPrompt}\n\nIMPORTANT:\n1. Use the provided structured tools (bash, list_directory, read_file, grep_search, write_file, edit_file) to inspect and edit the workspace.\n2. Be efficient with tool calls (typically 2-5 steps to gather key files like README.md and directory layout), then ALWAYS write a complete, well-structured final answer in the user's language.\n3. NEVER output raw <｜DSML｜...> or XML tool-call markup in your text response.`,
            messages: sanitizedMessages,
            tools: workspaceTools,
            maxSteps: 12,
            maxTokens,
            maxRetries: resolved.isLocal ? 0 : 2,
            abortSignal: combinedSignal,
            onError({ error }) {
              if (!signal?.aborted) {
                streamError = error;
              }
            },
          });

          const DSML_MARKERS = ["<｜DSML｜", "<|DSML|"];
          let rawBuffer = "";
          let lookahead = "";
          let suppressedDSML = false;
          let lastFinishReason = "";
          const collectedToolSummaries: string[] = [];

          const emitCleanDelta = (chunk: string) => {
            if (!chunk) return;
            fullText += chunk;
            this.deps.bus.emit(session.id, "message.delta", {
              messageId: assistantMessageId,
              delta: chunk,
            });
          };

          const flushSafeLookahead = (flushAll = false) => {
            if (!lookahead) return;
            for (const marker of DSML_MARKERS) {
              const idx = lookahead.indexOf(marker);
              if (idx !== -1) {
                emitCleanDelta(lookahead.slice(0, idx));
                lookahead = "";
                suppressedDSML = true;
                return;
              }
            }
            if (flushAll) {
              emitCleanDelta(lookahead);
              lookahead = "";
              return;
            }
            // Hold back any trailing substring that could be the start of a DSML marker
            let holdLen = 0;
            for (const marker of DSML_MARKERS) {
              const maxCheck = Math.min(lookahead.length, marker.length - 1);
              for (let len = maxCheck; len >= 1; len--) {
                if (marker.startsWith(lookahead.slice(lookahead.length - len))) {
                  holdLen = Math.max(holdLen, len);
                  break;
                }
              }
            }
            const safeEnd = lookahead.length - holdLen;
            if (safeEnd > 0) {
              emitCleanDelta(lookahead.slice(0, safeEnd));
              lookahead = lookahead.slice(safeEnd);
            }
          };

          try {
            for await (const part of result.fullStream) {
              if (signal?.aborted) break;
              if (part.type === "text-delta") {
                rawBuffer += part.textDelta;
                if (suppressedDSML) continue;
                lookahead += part.textDelta;
                flushSafeLookahead(false);
              } else if (part.type === "reasoning") {
                this.deps.bus.emit(session.id, "message.delta", {
                  messageId: assistantMessageId,
                  delta: "",
                  reasoningDelta: part.textDelta,
                });
              } else if ((part as { type: string }).type === "tool-result") {
                const tr = part as unknown as {
                  toolName?: string;
                  args?: unknown;
                  result?: unknown;
                };
                const snippet = JSON.stringify(tr.result ?? {}).slice(0, 3000);
                collectedToolSummaries.push(
                  `[${tr.toolName ?? "tool"}] args=${JSON.stringify(tr.args ?? {})} -> ${snippet}`,
                );
              } else if (part.type === "finish") {
                lastFinishReason = part.finishReason;
              } else if (part.type === "error") {
                if (!signal?.aborted) {
                  streamError = part.error;
                }
                break;
              }
            }
            if (!suppressedDSML) {
              flushSafeLookahead(true);
            }
          } catch (err) {
            if (!signal?.aborted) {
              streamError = err;
            }
          }

          // Fallback 1: if model still emitted raw DSML tool calls in text, execute them and summarize cleanly
          if (suppressedDSML && !signal?.aborted) {
            const recovered = await this.recoverFromDSMLText(
              session,
              workspacePath,
              rawBuffer,
              resolved.model,
              systemPrompt,
              sanitizedMessages,
              assistantMessageId,
              combinedSignal,
              maxTokens,
            );
            if (recovered) {
              fullText += recovered;
            }
          } else if (
            !signal?.aborted &&
            !streamError &&
            lastFinishReason === "tool-calls" &&
            collectedToolSummaries.length > 0
          ) {
            // Fallback 2: maxSteps exhausted while model was still calling tools (common with DeepSeek V4.1).
            // Run a guaranteed final tool-free synthesis turn so the user always gets a complete Markdown answer.
            const prefix = fullText.trim().length > 0 ? "\n\n" : "";
            if (prefix) {
              fullText += prefix;
              this.deps.bus.emit(session.id, "message.delta", {
                messageId: assistantMessageId,
                delta: prefix,
              });
            }

            const synthResult = streamText({
              model: resolved.model,
              system: `${systemPrompt}\n\nYou have already gathered sufficient workspace information from the tool calls below. Now write a thorough, well-structured final answer in Markdown in the user's language. Do NOT call any tools or output XML/DSML.`,
              messages: [
                ...sanitizedMessages,
                {
                  role: "user",
                  content: `Workspace tool results collected from ${workspacePath}:\n\n${collectedToolSummaries
                    .slice(-12)
                    .join("\n\n")}\n\nPlease synthesize these findings into a clear, comprehensive final answer for my request.`,
                },
              ],
              maxTokens,
              abortSignal: combinedSignal,
            });

            for await (const part of synthResult.fullStream) {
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
              }
            }
          }

          if (streamError && !signal?.aborted) {
            throw streamError instanceof Error ? streamError : new Error(String(streamError));
          }
        },
        { priority: "high", signal },
      );
    }

    const liveSnap = this.deps.bus.getActiveStream(session.id);
    // A turn can legitimately end without final text (aborted mid-reasoning or
    // tool-only). Persist what we have so the conversation never loses the
    // answer bubble entirely; the reasoning/tools stay inspectable.
    const hasFallbackContent = Boolean(liveSnap?.reasoning.trim() || liveSnap?.tools.length);
    const interrupted = Boolean(signal?.aborted);
    const finalContent =
      fullText.trim().length > 0 || !hasFallbackContent
        ? fullText
        : interrupted
          ? "（生成已中断，详见上方思考过程与工具调用。）"
          : "（本轮未生成文本回答，详见上方思考过程与工具调用。）";
    if (fullText.trim().length > 0 || hasFallbackContent) {
      await this.deps.store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        mode: "code",
        platform: input.platform,
        content: finalContent,
        metadata: {
          engine: "opencode",
          workspacePath,
          opencodeServerUsed: useOpenCodeV2,
          modelId: resolved.modelId,
          ...(interrupted ? { interrupted: true } : {}),
          ...(useOpenCodeV2 ? { opencodeVersion: opencodeHealth.version ?? "2.x" } : {}),
          ...(liveSnap?.reasoning ? { reasoning: liveSnap.reasoning } : {}),
          ...(liveSnap?.tools.length ? { tools: liveSnap.tools } : {}),
          ...(liveSnap?.diffs.length ? { diffs: liveSnap.diffs } : {}),
        },
      });
    }
    this.deps.bus.emit(session.id, "message.completed", {
      messageId: assistantMessageId,
      content: finalContent,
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
    signal?: AbortSignal,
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
      signal,
    });

    if (!approved || signal?.aborted) {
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
    signal?: AbortSignal,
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
      signal,
    });

    if (!approved || signal?.aborted) {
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

  private async ensureVercelCredential(client: OpenCodeClient): Promise<void> {
    if (this.vercelKeySynced) return;
    const key = this.deps.config.AI_GATEWAY_API_KEY?.trim();
    if (!key) return;
    try {
      await client.integration.connect.key({
        integrationID: "vercel",
        key,
        label: "Matrix Agent Vercel AI Gateway",
      });
      this.vercelKeySynced = true;
    } catch {
      // Non-fatal: OpenCode may already have a valid credential configured
    }
  }

  private async ensureRemoteSession(
    client: OpenCodeClient,
    session: Session,
    workspacePath: string,
    model?: { providerID: string; id: string },
  ): Promise<string> {
    if (model?.providerID === "vercel") {
      await this.ensureVercelCredential(client);
    }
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
    model?: { providerID: string; id: string },
    signal?: AbortSignal,
  ): Promise<string> {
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

    let fullText = "";
    let reasoningText = "";
    let executionError: Error | null = null;
    // OpenCode emits the tool name in `session.tool.input.started`, but not in
    // `session.tool.called` / `session.tool.success` (2.4.x payloads carry only
    // the call id). Cache the name so tool cards aren't all rendered as "tool".
    const toolNames = new Map<string, string>();
    const events = client.event.subscribe({ signal: streamController.signal });

    const emitTextDelta = (delta: string) => {
      if (!delta) return;
      fullText += delta;
      this.deps.bus.emit(session.id, "message.delta", {
        messageId: assistantMessageId,
        delta,
      });
    };

    const emitReasoningDelta = (reasoningDelta: string) => {
      if (!reasoningDelta) return;
      reasoningText += reasoningDelta;
      this.deps.bus.emit(session.id, "message.delta", {
        messageId: assistantMessageId,
        delta: "",
        reasoningDelta,
      });
    };

    const resolveToolName = (data: Record<string, unknown>): string => {
      const id = String(data.id ?? "");
      const cached = id ? toolNames.get(id) : undefined;
      if (cached) return cached;
      const native = data.native as { name?: unknown } | undefined;
      const name = data.name ?? native?.name;
      return typeof name === "string" && name.length > 0 ? name : "tool";
    };

    // `session.tool.success` returns structured content parts; flatten the text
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

    try {
      // Submit prompt once event subscription is initialized
      const promptPromise = client.session.prompt({
        sessionID: opencodeSessionId,
        text: prompt,
      });

      for await (const rawEvent of events) {
        const evt = rawEvent as { type?: string; data?: Record<string, unknown> };
        const data = evt.data ?? {};
        if (data.sessionID && data.sessionID !== opencodeSessionId) continue;

        switch (evt.type) {
          case "session.text.started": {
            // DeepSeek can emit a short preamble, call tools, then a final
            // answer as a second text part. Separate parts so they do not get
            // glued together ("I'll inspect.<final answer>").
            if (fullText.length > 0 && !fullText.endsWith("\n")) {
              emitTextDelta("\n\n");
            }
            break;
          }

          case "session.text.delta": {
            emitTextDelta(typeof data.delta === "string" ? data.delta : "");
            break;
          }

          case "session.reasoning.started": {
            // Each agent step starts a fresh reasoning block; keep the blocks
            // readable in the collapsed "思考过程" panel.
            if (reasoningText.length > 0 && !reasoningText.endsWith("\n")) {
              emitReasoningDelta("\n\n");
            }
            break;
          }

          case "session.reasoning.delta": {
            emitReasoningDelta(typeof data.delta === "string" ? data.delta : "");
            break;
          }

          case "session.tool.input.started": {
            const id = String(data.id ?? "");
            const name = typeof data.name === "string" ? data.name : undefined;
            if (id && name) toolNames.set(id, name);
            break;
          }

          case "session.tool.called": {
            this.deps.bus.emit(session.id, "tool.call", {
              callId: String(data.id ?? crypto.randomUUID()),
              engine: "opencode",
              toolName: resolveToolName(data),
              args: (data.input as Record<string, unknown>) ?? {},
            });
            break;
          }

          case "session.tool.success":
          case "session.tool.failed":
          case "session.tool.error": {
            const callId = String(data.id ?? "");
            this.deps.bus.emit(session.id, "tool.result", {
              callId,
              engine: "opencode",
              toolName: resolveToolName(data),
              ok: evt.type === "session.tool.success",
              result: flattenToolContent(data),
            });
            if (callId) toolNames.delete(callId);
            break;
          }

          case "permission.asked":
          case "permission.requested": {
            const requestID = String(data.id ?? "");
            if (requestID) {
              const resources = Array.isArray(data.resources)
                ? data.resources.map(String).join(", ")
                : "";
              void this.deps.approvalGate
                .requireApproval({
                  sessionId: session.id,
                  engine: "opencode",
                  toolName: String(data.action ?? "opencode.permission"),
                  riskLevel: "high",
                  summary: String(
                    data.message ??
                      `OpenCode permission: ${String(data.action ?? "action")}${resources ? ` (${resources})` : ""}`,
                  ),
                  payload: data,
                  signal: combinedSignal,
                })
                .then(({ approved }) => {
                  if (combinedSignal.aborted) return;
                  return client.permission.reply({
                    sessionID: opencodeSessionId,
                    requestID,
                    decision: approved ? "once" : "reject",
                  });
                })
                .catch(() => {});
            }
            break;
          }

          case "session.execution.succeeded":
          case "session.execution.interrupted":
          case "session.idle": {
            streamController.abort();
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
      }

      await promptPromise;

      if (executionError) {
        throw executionError;
      }

      // Sync any workspace file diffs produced by OpenCode V2 onto the SSE bus
      const diffs = await client.session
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
      if (executionError) {
        throw executionError;
      }
      if (timedOut) {
        throw new Error(`OpenCode turn timed out after ${timeoutMs}ms`);
      }
      if (signal?.aborted) {
        throw new Error("OpenCode turn aborted");
      }
      if (!streamController.signal.aborted) {
        throw err;
      }
    } finally {
      combinedSignal.removeEventListener("abort", onParentAbort);
      timeoutSignal.removeEventListener("abort", onTimeout);
      streamController.abort();
    }

    return fullText;
  }

  private async executeWorkspaceBash(
    session: Session,
    workspacePath: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    // Only simple read-only commands with relative paths run without approval.
    // Everything else (builds, installs, pipes, absolute paths, writes) is gated
    // so a model cannot silently execute arbitrary shell actions.
    if (!isSafeReadOnlyShellCommand(command)) {
      const approval = await this.deps.approvalGate.requireApproval({
        sessionId: session.id,
        engine: "opencode",
        toolName: "bash",
        riskLevel: "high",
        summary: `Run shell command: ${command.slice(0, 120)}`,
        payload: { command, cwd: workspacePath },
        signal,
      });
      if (!approval.approved) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `Command denied by user (${approval.request?.status ?? "denied"}).`,
        };
      }
    }

    if (signal?.aborted) {
      return { exitCode: 1, stdout: "", stderr: "Command aborted by user." };
    }

    const proc = Bun.spawn(["/bin/zsh", "-lc", command], {
      cwd: workspacePath,
      env: { ...process.env, GIT_PAGER: "cat", PAGER: "cat" },
      stdout: "pipe",
      stderr: "pipe",
    });

    const timeout = setTimeout(() => {
      try {
        proc.kill();
      } catch {}
    }, 15_000);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return {
        exitCode,
        stdout: stdout.slice(0, 12_000),
        stderr: stderr.slice(0, 4_000),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private buildWorkspaceTools(
    session: Session,
    workspacePath: string,
    signal?: AbortSignal,
  ): Record<string, CoreTool> {
    const emitCall = (toolName: string, args: Record<string, unknown>) => {
      const callId = crypto.randomUUID();
      this.deps.bus.emit(session.id, "tool.call", {
        callId,
        engine: "opencode",
        toolName,
        args,
      });
      return callId;
    };

    const emitResult = (
      callId: string,
      toolName: string,
      status: "success" | "error",
      result: unknown,
    ) => {
      this.deps.bus.emit(session.id, "tool.result", {
        callId,
        engine: "opencode",
        toolName,
        ok: status === "success",
        result,
      });
    };

    return {
      bash: tool({
        description: `Execute a shell command in the active project directory (${workspacePath}).`,
        parameters: z.object({
          command: z.string().describe("Shell command to execute"),
        }),
        execute: async ({ command }) => {
          const callId = emitCall("bash", { command });
          try {
            const res = await this.executeWorkspaceBash(session, workspacePath, command, signal);
            emitResult(callId, "bash", res.exitCode === 0 ? "success" : "error", res);
            return res;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitResult(callId, "bash", "error", { error: msg });
            return { exitCode: 1, stdout: "", stderr: msg };
          }
        },
      }),

      list_directory: tool({
        description: "List files and subdirectories inside the active project workspace.",
        parameters: z.object({
          path: z.string().optional().describe("Relative path inside workspace (default '.')"),
        }),
        execute: async ({ path }) => {
          const rel = path?.trim() || ".";
          const callId = emitCall("list_directory", { path: rel });
          try {
            const target = resolveInsideRoot(workspacePath, rel);
            if (!existsSync(target) || !statSync(target).isDirectory()) {
              const out = { error: `Directory not found: ${rel}` };
              emitResult(callId, "list_directory", "error", out);
              return out;
            }
            const entries = readdirSync(target, { withFileTypes: true })
              .filter((e) => e.name !== ".git" && e.name !== "node_modules")
              .map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : "file" }))
              .slice(0, 200);
            const out = { path: target, entries };
            emitResult(callId, "list_directory", "success", out);
            return out;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitResult(callId, "list_directory", "error", { error: msg });
            return { error: msg };
          }
        },
      }),

      read_file: tool({
        description: "Read a text file inside the active project workspace.",
        parameters: z.object({
          path: z.string().describe("Relative or absolute file path"),
          startLine: z.number().int().positive().optional(),
          endLine: z.number().int().positive().optional(),
        }),
        execute: async ({ path, startLine, endLine }) => {
          const callId = emitCall("read_file", { path, startLine, endLine });
          try {
            const target = resolveInsideRoot(workspacePath, path);
            if (!existsSync(target) || !statSync(target).isFile()) {
              const out = { error: `File not found: ${path}` };
              emitResult(callId, "read_file", "error", out);
              return out;
            }
            const raw = readFileSync(target, "utf8");
            const lines = raw.split("\n");
            const start = Math.max(1, startLine ?? 1);
            const end = Math.min(lines.length, endLine ?? start + 250);
            const content = lines.slice(start - 1, end).join("\n").slice(0, 16_000);
            const out = { path: target, totalLines: lines.length, startLine: start, endLine: end, content };
            emitResult(callId, "read_file", "success", out);
            return out;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitResult(callId, "read_file", "error", { error: msg });
            return { error: msg };
          }
        },
      }),

      grep_search: tool({
        description: "Search for a pattern across source files in the active project workspace.",
        parameters: z.object({
          pattern: z.string().describe("Search pattern"),
          subpath: z.string().optional().describe("Optional relative subdirectory"),
        }),
        execute: async ({ pattern, subpath }) => {
          const callId = emitCall("grep_search", { pattern, subpath });
          try {
            const target = resolveInsideRoot(workspacePath, subpath?.trim() || ".");
            const proc = Bun.spawn(
              [
                "grep",
                "-rn",
                "--exclude-dir=node_modules",
                "--exclude-dir=.git",
                "--exclude-dir=.next",
                "--exclude-dir=dist",
                pattern,
                target,
              ],
              { stdout: "pipe", stderr: "pipe" },
            );
            const stdout = await new Response(proc.stdout).text();
            await proc.exited;
            const matches = stdout.split("\n").filter(Boolean).slice(0, 80);
            const out = { count: matches.length, matches };
            emitResult(callId, "grep_search", "success", out);
            return out;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitResult(callId, "grep_search", "error", { error: msg });
            return { error: msg };
          }
        },
      }),
      write_file: tool({
        description: "Create or overwrite a file inside the active project workspace (requires user approval and emits a live Diff).",
        parameters: z.object({
          path: z.string().describe("Relative or absolute path inside workspace"),
          content: z.string().describe("Full file content to write"),
        }),
        execute: async ({ path, content }) => {
          const callId = emitCall("write_file", { path });
          try {
            const target = resolveInsideRoot(workspacePath, path);
            const relPath = relative(workspacePath, target) || path;
            const existed = existsSync(target) && statSync(target).isFile();
            const originalContent = existed ? readFileSync(target, "utf8") : "";
            const approval = await this.deps.approvalGate.requireApproval({
              sessionId: session.id,
              engine: "opencode",
              toolName: "write_file",
              riskLevel: existed ? "medium" : "low",
              summary: `${existed ? "Overwrite" : "Create"} file: ${relPath}`,
              payload: { path: target, bytes: content.length },
              signal,
            });
            if (!approval.approved) {
              const out = { error: `Write denied by user (${approval.request?.status ?? "denied"}).` };
              emitResult(callId, "write_file", "error", out);
              return out;
            }
            if (signal?.aborted) {
              const out = { error: "Write aborted by user." };
              emitResult(callId, "write_file", "error", out);
              return out;
            }
            mkdirSync(dirname(target), { recursive: true });
            writeFileSync(target, content, "utf8");
            this.deps.bus.emit(session.id, "code.diff", {
              filePath: relPath,
              originalContent,
              modifiedContent: content,
              unifiedDiff: `--- a/${relPath}\n+++ b/${relPath}`,
            });
            const out = { ok: true, path: relPath, bytes: content.length };
            emitResult(callId, "write_file", "success", out);
            return out;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitResult(callId, "write_file", "error", { error: msg });
            return { error: msg };
          }
        },
      }),

      edit_file: tool({
        description: "Replace an exact target snippet inside an existing workspace file and emit a live Diff for Monaco review.",
        parameters: z.object({
          path: z.string().describe("Relative or absolute path inside workspace"),
          target: z.string().describe("Exact existing text to replace"),
          replacement: z.string().describe("Replacement text"),
        }),
        execute: async ({ path, target: targetText, replacement }) => {
          const callId = emitCall("edit_file", { path });
          try {
            const filePath = resolveInsideRoot(workspacePath, path);
            const relPath = relative(workspacePath, filePath) || path;
            if (!existsSync(filePath) || !statSync(filePath).isFile()) {
              const out = { error: `File not found: ${relPath}` };
              emitResult(callId, "edit_file", "error", out);
              return out;
            }
            const originalContent = readFileSync(filePath, "utf8");
            if (!originalContent.includes(targetText)) {
              const out = { error: `Target snippet not found in ${relPath}` };
              emitResult(callId, "edit_file", "error", out);
              return out;
            }
            const approval = await this.deps.approvalGate.requireApproval({
              sessionId: session.id,
              engine: "opencode",
              toolName: "edit_file",
              riskLevel: "medium",
              summary: `Edit file: ${relPath}`,
              payload: { path: filePath },
              signal,
            });
            if (!approval.approved) {
              const out = { error: `Edit denied by user (${approval.request?.status ?? "denied"}).` };
              emitResult(callId, "edit_file", "error", out);
              return out;
            }
            if (signal?.aborted) {
              const out = { error: "Edit aborted by user." };
              emitResult(callId, "edit_file", "error", out);
              return out;
            }
            const modifiedContent = originalContent.replace(targetText, replacement);
            writeFileSync(filePath, modifiedContent, "utf8");
            this.deps.bus.emit(session.id, "code.diff", {
              filePath: relPath,
              originalContent,
              modifiedContent,
              unifiedDiff: `--- a/${relPath}\n+++ b/${relPath}`,
            });
            const out = { ok: true, path: relPath };
            emitResult(callId, "edit_file", "success", out);
            return out;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            emitResult(callId, "edit_file", "error", { error: msg });
            return { error: msg };
          }
        },
      }),
    };
  }

  /**
   * Recovers cleanly if a model (e.g. DeepSeek V4.1) emits raw `<｜DSML｜ calls>` XML in plain text
   * instead of using structured tool_calls: executes all extracted workspace tool invocations
   * (bash, list_directory, read_file, grep_search, write_file, edit_file) and generates a clean summary.
   */
  private async recoverFromDSMLText(
    session: Session,
    workspacePath: string,
    rawText: string,
    model: Parameters<typeof streamText>[0]["model"],
    systemPrompt: string,
    sanitizedMessages: Array<{ role: "user" | "assistant"; content: string }>,
    assistantMessageId: string,
    abortSignal: AbortSignal,
    maxTokens: number,
  ): Promise<string> {
    const workspaceTools = this.buildWorkspaceTools(session, workspacePath, abortSignal);
    const invokePattern =
      /<[｜|]DSML[｜|]\s*invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*invoke>/g;
    const paramPattern =
      /<[｜|]DSML[｜|]\s*parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/[｜|]DSML[｜|]\s*parameter>/g;

    const toolOutputs: string[] = [];
    for (const invokeMatch of rawText.matchAll(invokePattern)) {
      if (abortSignal.aborted) break;
      const toolName = invokeMatch[1]?.trim() ?? "";
      const body = invokeMatch[2] ?? "";
      const params: Record<string, unknown> = {};
      for (const paramMatch of body.matchAll(paramPattern)) {
        const key = paramMatch[1]?.trim();
        const rawVal = paramMatch[2]?.trim() ?? "";
        if (!key) continue;
        if (/^\d+$/.test(rawVal)) {
          params[key] = Number(rawVal);
        } else {
          params[key] = rawVal;
        }
      }

      const targetTool = workspaceTools[toolName];
      if (targetTool && typeof targetTool.execute === "function") {
        try {
          const res = await targetTool.execute(params as never, {
            toolCallId: crypto.randomUUID(),
            messages: [],
          });
          toolOutputs.push(
            `[${toolName}] args=${JSON.stringify(params)}\nresult=${JSON.stringify(res).slice(0, 8000)}`,
          );
        } catch (err) {
          toolOutputs.push(
            `[${toolName}] error=${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    if (toolOutputs.length === 0) {
      const cleaned = rawText
        .replace(/<[｜|]DSML[｜|][\s\S]*?<\/[｜|]DSML[｜|]\s*calls>/g, "")
        .trim();
      if (cleaned) {
        this.deps.bus.emit(session.id, "message.delta", {
          messageId: assistantMessageId,
          delta: cleaned,
        });
      }
      return cleaned;
    }

    let summaryText = "";
    const summaryResult = streamText({
      model,
      system: `${systemPrompt}\n\nSummarize the executed workspace tool results clearly in Markdown for the user. Do NOT output any XML or DSML tags.`,
      messages: [
        ...sanitizedMessages,
        {
          role: "user",
          content: `Here are the tool execution results from ${workspacePath}:\n\n${toolOutputs.join("\n\n---\n\n")}\n\nPlease answer my original request based on these results.`,
        },
      ],
      maxTokens,
      abortSignal,
    });

    for await (const part of summaryResult.fullStream) {
      if (abortSignal.aborted) break;
      if (part.type === "text-delta") {
        summaryText += part.textDelta;
        this.deps.bus.emit(session.id, "message.delta", {
          messageId: assistantMessageId,
          delta: part.textDelta,
        });
      }
    }
    return summaryText;
  }
}
