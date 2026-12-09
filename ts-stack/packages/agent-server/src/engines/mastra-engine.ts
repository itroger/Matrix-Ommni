import { createHash } from "node:crypto";
import { Mastra } from "@mastra/core";
import { Agent, type ToolsetsInput } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { jsonSchema, tool, type CoreTool, type UserContent } from "ai";
import { z } from "zod";
import type {
  ModelTier,
  SendMessageRequest,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import {
  sanitizeConversationHistory,
  type CoreConfig,
  type MCPRegistry,
  type ModelRouter,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";
import type { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";

export interface MastraEngineDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  localModels: LocalMlxModelManager;
  /** Vision channel manager (mlx_vlm.server :8083) for image attachments. */
  vlmModels: LocalMlxVlmManager;
  store: PgVectorStore;
  mcpRegistry: MCPRegistry;
  approvalGate: ApprovalGate;
  memoryBridge: MemoryBridge;
  bus: SSEEventBus;
  workflowEngine?: MatrixWorkflowEngine;
  ragEngine?: MatrixRagEngine;
  networkEngine?: MatrixAgentNetworkEngine;
  evalsEngine?: MatrixEvalsEngine;
  telemetry?: MatrixTelemetry;
}

/**
 * Chat Mode Engine powered by native Mastra (`Mastra` instance + `Agent.stream()`):
 * - Native `Agent.stream()` execution lifecycle with `toolsets`
 * - Persistent Working Memory (user profile & preferences stored in PostgreSQL)
 * - PostgreSQL 16 + `pgvector` semantic recall (2304-dim cosine similarity across sessions)
 * - Built-in Mastra Memory tools (`memory_update_working_memory`, `memory_save_fact`, `memory_recall`)
 * - All registered MCP tools (macOS AppleScript Browser / Apps / Notes / Calendar / Git)
 */

/** Hard cap on decoded textual attachment content injected into a prompt. */
const ATTACHMENT_TEXT_LIMIT = 48_000;

/**
 * Instructions for PUP auto-image turns (MLX_VLM_MODEL explicitly selected in
 * the picker): the model acts as the FLUX 3 Klein prompt upsampler instead of
 * a general chat assistant, so its reply is the finished caption the image
 * model consumes. Mirrors the role `mlx_vlm.models.flux3.upsampler
 * .Flux3PromptUpsampler` plays inside `infra/mlx-imagegen/server.py`.
 */
const PUP_AUTO_IMAGE_INSTRUCTIONS = [
  "You are the FLUX 3 Klein prompt upsampler for a local text-to-image pipeline.",
  "Turn the user's request into ONE detailed English scene caption for image generation.",
  "Output ONLY the caption as flowing prose — no preamble, no explanations, no questions, no markdown.",
  "Describe the subject, setting, lighting, composition, camera angle, style, and mood concretely.",
  "If the user references or revises an earlier caption, rewrite the caption accordingly.",
].join(" ");

/**
 * OpenAI-compatible providers routed by ModelRouter that cannot accept image parts.
 * `"mlx-vlm"` is intentionally absent: it is the local vision channel.
 */
const VISION_UNSUPPORTED_PROVIDERS: ReadonlySet<string> = new Set(["mlx", "deepseek"]);

/** MIME patterns whose payloads can be safely decoded and inlined as prompt text. */
const TEXTUAL_MIME_PATTERNS: RegExp[] = [
  /^text\//,
  /^application\/(json|xml|javascript|typescript|x-yaml|x-sh|toml)$/,
  /^\w+\/(json|xml|yaml|csv)$/,
];

function isTextualMime(mime: string): boolean {
  const normalized = mime.toLowerCase();
  return TEXTUAL_MIME_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * Inline payload strings larger than this are stripped from the value returned
 * to the model. Base64 images are megabytes; the transcript and the UI still
 * receive the full payload via emitMastraToolResult, only the model's context
 * is protected. Textual tool results under this size pass through untouched.
 */
const MAX_INLINE_TOOL_RESULT_CHARS = 4096;

/**
 * Condenses a tool result before it re-enters the model's context. Binary
 * payloads (base64 images from image.generate / image.edit) are replaced with
 * a note pointing at the saved file; everything else is returned as-is.
 * Without this, one image generation added ~1.6M tokens to the follow-up
 * prefill request, OOM'd the MLX Metal heap, killed mlx_lm.server's
 * generation thread, and turned every later request into a 404 "Not Found".
 */
export function condenseToolResultForModel(result: unknown): unknown {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return result;
  }
  const record = result as Record<string, unknown>;
  const data = record.data;
  if (typeof data !== "string" || data.length <= MAX_INLINE_TOOL_RESULT_CHARS) {
    return result;
  }
  const { data: _omitted, ...rest } = record;
  return {
    ...rest,
    note:
      `Inline payload (${String(record.mimeType ?? "binary")}, ${data.length} chars) omitted from this tool result for the model; ` +
      `the image was saved${typeof rest.path === "string" ? ` to ${rest.path}` : ""} and rendered to the user directly.`,
  };
}

/**
 * Turn deadline for the Mastra chat stream. `MLX_TIMEOUT_MS` is an IDLE
 * budget for model inference, not a wall-clock cap on the whole turn:
 * MCP tools execute inside the stream and carry their own (much larger)
 * budgets — `image.generate` runs 1–3 minutes against IMAGEGEN_TIMEOUT_MS —
 * so the deadline is suspended while a tool (or an approval-gate wait) is in
 * flight and re-armed whenever the model produces output. Without this, a
 * successful image generation still aborted the stream at the 120s default
 * and the turn ended as a "生成失败 The operation timed out." error card
 * right after the image had rendered.
 */
export class TurnDeadline {
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private suspendedCount = 0;

  constructor(
    private readonly idleTimeoutMs: number,
    external?: AbortSignal,
  ) {
    if (external?.aborted) {
      this.controller.abort(external.reason);
    } else if (external) {
      external.addEventListener(
        "abort",
        () => this.controller.abort(external.reason),
        { once: true },
      );
    }
    this.arm();
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get aborted(): boolean {
    return this.controller.signal.aborted;
  }

  /** Pushes the idle deadline out; call on every stream event. */
  touch(): void {
    if (this.suspendedCount === 0 && !this.controller.signal.aborted) {
      this.arm();
    }
  }

  /** Freezes the deadline while a tool / approval wait runs under its own budget. */
  suspend(): void {
    this.suspendedCount += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Re-arms the deadline after the last suspended section completes. */
  resume(): void {
    this.suspendedCount = Math.max(0, this.suspendedCount - 1);
    if (this.suspendedCount === 0 && !this.controller.signal.aborted) {
      this.arm();
    }
  }

  /** Clears the pending timer once the turn settles (completed or failed). */
  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.controller.abort(
        new DOMException("The operation timed out.", "TimeoutError"),
      );
    }, this.idleTimeoutMs);
  }
}

function buildApprovalScope(args: Record<string, unknown>): string {
  const canonical = JSON.stringify(
    Object.keys(args)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = args[key];
        return acc;
      }, {}),
  );
  if (canonical.length <= 256) return canonical;
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

function formatAttachmentBytes(bytes = 0): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)}MB`
    : `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

export class MastraChatEngine {
  private readonly deps: MastraEngineDeps;
  private readonly mastraToolParts = new Map<
    string,
    { messageId: string; part: Extract<TranscriptPart, { kind: "tool" }> }
  >();

  constructor(deps: MastraEngineDeps) {
    this.deps = deps;
  }

  async handleMessage(
    session: Session,
    input: SendMessageRequest,
    assistantMessageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const tier = input.modelTier ?? session.modelTier;
    let resolved = this.deps.modelRouter.resolve(
      tier,
      "chat",
      input.localModelId,
    );

    // Channel routing: the selected model decides, except that local
    // text-model turns carrying image/audio attachments are rerouted to the
    // `mlx_vlm.server` vision channel (:8083) so the model actually sees the
    // media instead of a degraded placeholder. Pure-text turns always stay
    // on `mlx_lm.server`; cloud (deepseek) turns keep their own handling.
    const hasMultimodalAttachments = (input.attachments ?? []).some((a) => {
      const mime = a.mime.toLowerCase();
      return mime.startsWith("image/") || mime.startsWith("audio/");
    });
    if (hasMultimodalAttachments && resolved.provider === "mlx") {
      // Only reroute when the vision channel is actually up; otherwise keep
      // the text model and let media degrade to placeholders as before.
      const vlmHealth = await this.deps.modelRouter.checkLocalVLMHealth();
      if (vlmHealth.ok) {
        resolved = this.deps.modelRouter.resolveVision();
      }
    }

    // PUP auto-image mode: the user explicitly picked MLX_VLM_MODEL (the
    // FLUX 3 Klein PUP) in the picker, so the turn is a prompt-upsampling
    // session — PUP's reply is fed straight into image.generate below. The
    // attachment-based vision reroute above must NOT trigger this: there the
    // user picked a text model and PUP only stands in to see the media.
    const pupAutoImage =
      this.deps.config.MLX_VLM_AUTO_IMAGE &&
      input.localModelId === this.deps.config.MLX_VLM_MODEL;

    // 1. Load Working Memory (persistent user profile), pgvector Semantic Recall, and recent session history
    const [workingMemory, recalledMemories, bridgeContext, history] = await Promise.all([
      this.deps.store.getWorkingMemory().catch(() => ""),
      this.deps.store.semanticRecall(input.content, { limit: 5, minSimilarity: 0.14 }).catch(() => []),
      this.deps.memoryBridge.getPromptContext(session.id, "chat").catch(() => ""),
      this.deps.store.listMessages(session.id, 30),
    ]);

    const workingMemorySection = workingMemory
      ? `## Working Memory (Persistent User Profile)\n${workingMemory}`
      : "## Working Memory\n(Empty — whenever the user shares their name, preferences, tech stack, habits, or ongoing goals, call `memory_update_working_memory` to remember them across all future sessions.)";

    const recallSection =
      recalledMemories.length > 0
        ? `## Semantically Recalled Long-Term Memories (pgvector)\n${recalledMemories
            .map((m) => `- [${m.kind}] ${m.content}`)
            .join("\n")}`
        : "";

    // In PUP auto-image mode the model is a captioner, not an assistant: skip
    // the agent persona, working memory, recall, and tools so its entire
    // reply is the scene caption the image model consumes.
    const instructions = pupAutoImage
      ? PUP_AUTO_IMAGE_INSTRUCTIONS
      : [
          "You are Matrix Agent in Chat Mode (powered by Mastra).",
          "Be concise, helpful, and directly invoke the available macOS/MCP tools whenever the user asks to open Chrome, search the web, open an app, check Calendar, manage Notes, or inspect Git status.",
          "Do NOT say you cannot open browsers or apps—use the provided tools immediately.",
          "Use `memory_update_working_memory` to maintain an accurate persistent profile of the user, `memory_save_fact` to store important facts/decisions, and `memory_recall` to search older conversations.",
          "Use `rag_search_knowledge` to search the local @mastra/rag pgvector knowledge base, `rag_ingest_path` to index local files or folders into the knowledge base, and `rag_list_documents` to inspect indexed documents.",
          "For complex multi-domain tasks that require combining knowledge base research, live workspace/calendar inspection, and structured report writing, invoke `network_collaborate` to delegate across the Mastra Agent Network.",
          workingMemorySection,
          recallSection,
          bridgeContext,
          input.context?.activeApp
            ? `[Active macOS Context] App: ${input.context.activeApp}${
                input.context.selectedText ? `\nSelected Text:\n${input.context.selectedText}` : ""
              }`
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");

    // 2. Build native Mastra Memory tools + MCP tools (skipped in PUP
    // auto-image mode: the captioner turn carries no tools).
    const deadline = new TurnDeadline(this.deps.config.MLX_TIMEOUT_MS, signal);
    const memoryTools = pupAutoImage
      ? {}
      : this.buildMastraMemoryTools(session.id, tier, signal, deadline);
    const mcpTools = pupAutoImage
      ? {}
      : this.buildMCPCoreTools(session.id, signal, deadline);

    // 3. Instantiate a real Mastra runtime with the Chat Agent bound to the resolved model
    const chatAgent = new Agent({
      name: "matrix-chat-assistant",
      instructions,
      model: resolved.model,
      tools: memoryTools,
    });

    const mastra = new Mastra({
      agents: { matrixChat: chatAgent },
    });
    const managedAgent = mastra.getAgent("matrixChat");

    this.deps.bus.emit(session.id, "message.started", {
      messageId: assistantMessageId,
      engine: "mastra",
      modelId: resolved.modelId,
    });

    let fullText = "";

    // The OTel span must wrap the actual turn so it records real duration and
    // captures exceptions thrown by the stream/generation lifecycle.
    const spanAttributes: Record<string, string | number | boolean> = {
      sessionId: session.id,
      modelId: resolved.modelId,
      provider: resolved.provider,
    };

    const runTurn = async () => {
      // Suspend the idle deadline while waiting in the MLX serial queue and
      // while swapping/loading local model weights; resume once generation begins.
      deadline.suspend();
      let deadlineResumed = false;
      const resumeDeadlineOnce = () => {
        if (!deadlineResumed) {
          deadlineResumed = true;
          deadline.resume();
        }
      };
      try {
        await this.deps.modelRouter.executeWithGuard(
          resolved,
          `mastra:chat:${session.id}`,
          async () => {
        // The servers host one MLX model at a time; swap weights while holding
        // the queue lock so a concurrent turn cannot change it mid-generation.
        if (resolved.isLocal) {
          if (resolved.provider === "mlx-vlm") {
            await this.deps.vlmModels.ensureLoaded(resolved.modelId);
          } else {
            await this.deps.localModels.ensureLoaded(resolved.modelId);
          }
        }
        resumeDeadlineOnce();
        let streamError: unknown = null;
        // combinedSignal: user stop signal + idle deadline. The deadline is
        // created next to the tool builders (it must outlive the guard
        // callback so executeMCPTool can suspend it around tool calls).
        const combinedSignal = deadline.signal;
        const sanitizedMessages = sanitizeConversationHistory(history);

        // Rebuild the current turn's user message with attachment parts so the
        // model actually receives uploaded files/images (chat mode previously
        // dropped `input.attachments` entirely). The turn queue persists the
        // user row right before runTurn, so the last sanitized message is
        // always the current prompt.
        const outgoingMessages: Array<
          { role: "user"; content: string | UserContent } | { role: "assistant"; content: string }
        > = sanitizedMessages.map((m) => ({ role: m.role, content: m.content }));
        const attachmentContent = this.buildUserContentWithAttachments(input, resolved.provider);
        if (attachmentContent) {
          const last = outgoingMessages[outgoingMessages.length - 1];
          if (last && last.role === "user") {
            last.content = attachmentContent;
          } else {
            outgoingMessages.push({ role: "user", content: attachmentContent });
          }
        }

        const maxTokens = resolved.isLocal
          ? this.deps.config.MLX_MAX_TOKENS
          : Math.max(8192, this.deps.config.MLX_MAX_TOKENS);

        const toolsets: ToolsetsInput =
          Object.keys(mcpTools).length > 0 ? { mcp: mcpTools } : {};

        // Stream natively through Mastra's `Agent.stream()` lifecycle
        const result = await managedAgent.stream(outgoingMessages, {
          instructions,
          toolsets,
          maxSteps: 6,
          maxTokens,
          maxRetries: resolved.isLocal ? 0 : 2,
          abortSignal: combinedSignal,
          onError({ error }) {
            if (!signal?.aborted) {
              streamError = error;
            }
          },
        });

        let fullReasoning = "";
        let textStarted = false;
        let reasoningStarted = false;
        const textPartId = `${assistantMessageId}:text`;
        const reasoningPartId = `${assistantMessageId}:reasoning`;

        try {
          for await (const part of result.fullStream) {
            deadline.touch();
            if (signal?.aborted) break;
            if (part.type === "text-delta") {
              fullText += part.textDelta;
              // In auto-image mode PUP's caption is an internal model input,
              // not an assistant answer. Keep it out of the live transcript.
              if (pupAutoImage) continue;
              if (!textStarted) {
                textStarted = true;
                this.deps.bus.emit(session.id, "message.part.started", {
                  messageId: assistantMessageId,
                  part: { kind: "text", partId: textPartId, text: "" },
                });
              }
              this.deps.bus.emit(session.id, "message.part.delta", {
                messageId: assistantMessageId,
                partId: textPartId,
                kind: "text",
                delta: part.textDelta,
              });
            } else if (part.type === "reasoning") {
              fullReasoning += part.textDelta;
              if (pupAutoImage) continue;
              if (!reasoningStarted) {
                reasoningStarted = true;
                this.deps.bus.emit(session.id, "message.part.started", {
                  messageId: assistantMessageId,
                  part: { kind: "reasoning", partId: reasoningPartId, text: "" },
                });
              }
              this.deps.bus.emit(session.id, "message.part.delta", {
                messageId: assistantMessageId,
                partId: reasoningPartId,
                kind: "reasoning",
                delta: part.textDelta,
              });
            } else if (part.type === "error") {
              if (!signal?.aborted) {
                streamError = part.error;
              }
              break;
            }
          }

          if (textStarted && fullText) {
            this.deps.bus.emit(session.id, "message.part.updated", {
              messageId: assistantMessageId,
              part: { kind: "text", partId: textPartId, text: fullText },
            });
          }
          if (reasoningStarted && fullReasoning) {
            this.deps.bus.emit(session.id, "message.part.updated", {
              messageId: assistantMessageId,
              part: { kind: "reasoning", partId: reasoningPartId, text: fullReasoning },
            });
          }
        } catch (err) {
          if (!signal?.aborted) {
            streamError = err;
          }
        }

        if (streamError && !signal?.aborted) {
          throw streamError instanceof Error ? streamError : new Error(String(streamError));
        }

        // PUP auto-image: the model's reply IS the expanded caption, so feed
        // it straight into the image model (upsample=false — no second PUP
        // pass inside mlx-imagegen). The emitted image.generate tool part
        // rides the same assistant message: it streams to clients live, is
        // persisted with the parts snapshot below, and renders inline. A
        // generation failure must not fail the turn — the internal caption is
        // deliberately hidden and the tool part carries the error status.
        if (!signal?.aborted && pupAutoImage && fullText.trim().length > 0) {
          try {
            await this.executeMCPTool(
              session.id,
              "image.generate",
              { prompt: fullText.trim(), upsample: false },
              signal,
              deadline,
            );
          } catch {
            // already surfaced as an error tool part
          }
        }

        // `result.usage` may stay pending forever after an abort; never await
        // it once the turn has been stopped.
        const rawUsage = signal?.aborted ? undefined : await result.usage.catch(() => undefined);
        const validUsage =
          rawUsage &&
          Number.isFinite(rawUsage.promptTokens) &&
          Number.isFinite(rawUsage.completionTokens)
            ? {
                promptTokens: Math.max(0, Math.trunc(rawUsage.promptTokens)),
                completionTokens: Math.max(0, Math.trunc(rawUsage.completionTokens)),
              }
            : undefined;

        // A stopped turn must not persist or broadcast a completion: the
        // stopped-turn finalizer owns interrupted output end to end.
        // Persist whenever the turn produced *anything* visible: prose, but
        // also tool/image parts. A turn that ends right after image.generate
        // with no closing prose used to be dropped entirely here, so the
        // generated image vanished once the user switched sessions.
        const liveSnap = !signal?.aborted ? this.deps.bus.getActiveStream(session.id) : undefined;
        const parts = liveSnap?.parts ?? [];
        const hasTurnContent =
          fullText.trim().length > 0 || parts.length > 0 || (liveSnap?.tools.length ?? 0) > 0;
        if (!signal?.aborted && hasTurnContent) {
          await this.deps.store.appendMessage({
            sessionId: session.id,
            role: "assistant",
            mode: "chat",
            platform: input.platform,
            content: pupAutoImage ? "" : fullText,
            metadata: {
              engine: "mastra",
              modelId: resolved.modelId,
              provider: resolved.provider,
              recalledMemoriesCount: recalledMemories.length,
              usage: validUsage,
              ...(parts.length ? { parts, partsVersion: 1 } : {}),
              ...(fullReasoning || liveSnap?.reasoning
                ? { reasoning: fullReasoning || liveSnap?.reasoning }
                : {}),
              ...(liveSnap?.tools.length ? { tools: liveSnap.tools } : {}),
            },
          });
        }

        if (!signal?.aborted) {
          this.deps.bus.emit(session.id, "message.completed", {
            messageId: assistantMessageId,
            content: pupAutoImage ? "" : fullText,
            engine: "mastra",
            modelId: resolved.modelId,
            usage: validUsage,
            ...(this.deps.bus.getActiveStream(session.id)?.parts.length
              ? { parts: this.deps.bus.getActiveStream(session.id)!.parts }
              : {}),
            ...(fullReasoning ? { reasoning: fullReasoning } : {}),
          });
        }

        // Non-blocking Mastra Evals scoring for observability
        if (this.deps.evalsEngine && !signal?.aborted && fullText.trim().length > 0) {
          void this.deps.evalsEngine
            .evaluateTurn({
              source: "chat",
              sessionId: session.id,
              modelId: resolved.modelId,
              input: input.content,
              output: fullText,
              context: recalledMemories.map((m) => m.content).join("\n"),
            })
            .catch(() => {});
        }
      },
        { priority: "normal", signal },
      );
      } finally {
        resumeDeadlineOnce();
      }
    };

    try {
      if (this.deps.telemetry) {
        // `withSpan` records the attributes object by reference once the wrapped
        // fn resolves, so mutating it here persists `outputChars` into the span.
        await this.deps.telemetry.withSpan("mastra.chat.turn", spanAttributes, async () => {
          await runTurn();
          spanAttributes.outputChars = fullText.length;
        });
      } else {
        await runTurn();
      }
    } finally {
      // The turn has settled either way; drop the pending idle timer and any
      // orphaned tool-part entries left behind by aborted/throwing tools.
      for (const key of Array.from(this.mastraToolParts.keys())) {
        if (key.startsWith(`${session.id}:`)) {
          this.mastraToolParts.delete(key);
        }
      }
      deadline.dispose();
    }
  }

  /**
   * Builds the multimodal user content (text + image/file parts) for the
   * current turn. Returns null when the turn carries no attachments, in which
   * case the plain sanitized text message is used unchanged.
   *
   * - Textual attachments are decoded and inlined so the model can read them.
   * - Images are sent as native image parts when the resolved provider's
   *   OpenAI-compatible channel supports them; otherwise they degrade to an
   *   explicit placeholder instead of hard-failing the whole request.
   * - Audio attachments always degrade to placeholders: the turn itself is
   *   rerouted to the VLM channel, but `@ai-sdk/openai-compatible` cannot
   *   serialize audio parts (`input_audio`), so the raw bytes would fail the
   *   request before reaching the model.
   */
  private buildUserContentWithAttachments(
    input: SendMessageRequest,
    provider: string,
  ): UserContent | null {
    const attachments = input.attachments ?? [];
    if (attachments.length === 0) return null;

    const supportsVision = !VISION_UNSUPPORTED_PROVIDERS.has(provider);
    const parts: UserContent = [];
    const text = input.content.trim();
    if (text) {
      parts.push({ type: "text", text });
    }

    for (const attachment of attachments) {
      const mime = attachment.mime.toLowerCase();
      const isImage = mime.startsWith("image/");

      if (isImage && supportsVision) {
        // Send images as data-URL STRINGS, not Uint8Array: Mastra's
        // MessageList serializes `part.image.toString()` into an intermediate
        // file part, so raw bytes degrade to "137,80,78,…" and the turn fails
        // with "Invalid URL". A `data:` URL string survives that hop, and the
        // AI SDK core layer then re-parses it into bytes for the provider's
        // `image_url` payload.
        parts.push({
          type: "image",
          image: `data:${mime};base64,${attachment.data}`,
          ...(mime ? { mimeType: mime } : {}),
        });
        continue;
      }

      if (isTextualMime(attachment.mime)) {
        const decoded = Buffer.from(attachment.data, "base64").toString("utf8");
        parts.push({
          type: "text",
          text:
            `[用户附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）]\n` +
            "```\n" +
            decoded.slice(0, ATTACHMENT_TEXT_LIMIT) +
            (decoded.length > ATTACHMENT_TEXT_LIMIT ? "\n…（内容过长已截断）" : "") +
            "\n```",
        });
        continue;
      }

      const isAudio = mime.startsWith("audio/");
      parts.push({
        type: "text",
        text: isImage
          ? `[图片附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）— 当前模型通道不支持图片输入，无法查看图片内容]`
          : isAudio
            ? `[音频附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）— 当前通道无法传输音频内容，请改用文字描述]`
            : `[二进制附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）— 无法解码为文本，模型无法读取其内容]`,
      });
    }

    return parts;
  }

  private emitMastraToolStarted(
    sessionId: string,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): void {
    const messageId =
      this.deps.bus.getActiveStream(sessionId)?.messageId ?? `mastra-${sessionId}`;
    const part: Extract<TranscriptPart, { kind: "tool" }> = {
      kind: "tool",
      partId: callId,
      callId,
      toolName,
      args,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    this.mastraToolParts.set(`${sessionId}:${callId}`, { messageId, part });
    this.deps.bus.emit(sessionId, "message.part.started", { messageId, part });
  }

  private emitMastraToolResult(
    sessionId: string,
    callId: string,
    toolName: string,
    ok: boolean,
    result: unknown,
  ): void {
    const key = `${sessionId}:${callId}`;
    const context = this.mastraToolParts.get(key);
    const messageId =
      context?.messageId ??
      this.deps.bus.getActiveStream(sessionId)?.messageId ??
      `mastra-${sessionId}`;
    const part: Extract<TranscriptPart, { kind: "tool" }> = {
      kind: "tool",
      partId: callId,
      callId,
      toolName,
      args: context?.part.args ?? {},
      status: ok ? "success" : "error",
      result,
      startedAt: context?.part.startedAt ?? new Date().toISOString(),
      completedAt: new Date().toISOString(),
    };
    this.deps.bus.emit(sessionId, "message.part.updated", { messageId, part });
    this.mastraToolParts.delete(key);
  }

  private buildMastraMemoryTools(
    sessionId: string,
    modelTier: ModelTier,
    signal?: AbortSignal,
    deadline?: TurnDeadline,
  ) {
    const emitCall = (toolName: string, args: Record<string, unknown>) => {
      const callId = crypto.randomUUID();
      this.emitMastraToolStarted(sessionId, callId, toolName, args);
      return callId;
    };

    const emitResult = (callId: string, toolName: string, ok: boolean, result: unknown) => {
      this.emitMastraToolResult(sessionId, callId, toolName, ok, result);
    };

    const cleanupToolPart = (callId: string) => {
      this.mastraToolParts.delete(`${sessionId}:${callId}`);
    };

    return {
      memory_update_working_memory: createTool({
        id: "memory_update_working_memory",
        description:
          "Update the user's persistent Working Memory profile (Markdown summary of their name, preferences, tech stack, habits, and long-term goals).",
        inputSchema: z.object({
          profileMarkdown: z
            .string()
            .min(1)
            .describe("Complete updated Markdown profile of the user"),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("memory.update_working_memory", {
            length: context.profileMarkdown.length,
          });
          try {
            const saved = await this.deps.store.upsertWorkingMemory(
              context.profileMarkdown,
              sessionId,
            );
            const out = { ok: true, id: saved.id };
            emitResult(callId, "memory.update_working_memory", true, out);
            return out;
          } catch (err) {
            const out = { ok: false, error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "memory.update_working_memory", false, out);
            return out;
          }
        },
      }),

      memory_save_fact: createTool({
        id: "memory_save_fact",
        description:
          "Persist an important fact, preference, or decision into long-term pgvector semantic memory.",
        inputSchema: z.object({
          content: z.string().min(1).describe("Concise fact or decision to remember"),
          kind: z.enum(["fact", "preference", "decision", "summary"]).default("fact"),
          importance: z.number().min(0).max(1).default(0.7),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("memory.save_fact", {
            kind: context.kind,
            content: context.content.slice(0, 80),
          });
          try {
            const saved = await this.deps.store.saveMemory({
              sessionId,
              sourceMode: "chat",
              kind: context.kind,
              content: context.content,
              importance: context.importance,
            });
            const out = { ok: true, id: saved.id };
            emitResult(callId, "memory.save_fact", true, out);
            return out;
          } catch (err) {
            const out = { ok: false, error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "memory.save_fact", false, out);
            return out;
          }
        },
      }),

      memory_recall: createTool({
        id: "memory_recall",
        description:
          "Search long-term pgvector semantic memory across past sessions for relevant facts, preferences, or decisions.",
        inputSchema: z.object({
          query: z.string().min(1).describe("Natural language search query"),
          limit: z.number().int().min(1).max(15).default(6),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("memory.recall", { query: context.query });
          try {
            const hits = await this.deps.store.semanticRecall(context.query, {
              limit: context.limit,
              minSimilarity: 0.08,
            });
            const out = {
              count: hits.length,
              memories: hits.map((h) => ({
                kind: h.kind,
                content: h.content,
                similarity: h.similarity,
                createdAt: h.createdAt,
              })),
            };
            emitResult(callId, "memory.recall", true, out);
            return out;
          } catch (err) {
            const out = { ok: false, error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "memory.recall", false, out);
            return out;
          }
        },
      }),

      workflow_run_daily_briefing: createTool({
        id: "workflow_run_daily_briefing",
        description:
          "Run the Mastra Daily Briefing workflow (gathers Calendar, Notes, Working Memory & Git, drafts briefing, and suspends for confirmation before saving to Apple Notes). Saving always requires explicit human approval.",
        inputSchema: z.object({}),
        execute: async () => {
          const callId = emitCall("workflow.daily-briefing", {});
          if (!this.deps.workflowEngine) {
            const out = { error: "Workflow engine not initialized" };
            emitResult(callId, "workflow.daily-briefing", false, out);
            return out;
          }
          deadline?.suspend();
          try {
            const res = await this.deps.workflowEngine.startWorkflow("daily-briefing", {
              modelTier,
            });
            emitResult(callId, "workflow.daily-briefing", true, res);
            return res;
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "workflow.daily-briefing", false, out);
            return out;
          } finally {
            cleanupToolPart(callId);
            deadline?.resume();
          }
        },
      }),

      workflow_resume_daily_briefing: createTool({
        id: "workflow_resume_daily_briefing",
        description:
          "Resume a suspended Daily Briefing workflow run. Saving to Apple Notes (approved=true) always requires explicit human approval via the approval gate.",
        inputSchema: z.object({
          runId: z.string().min(1),
          approved: z.boolean(),
          customTitle: z.string().optional(),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("workflow.daily-briefing.resume", {
            runId: context.runId,
            approved: context.approved,
          });
          if (!this.deps.workflowEngine) {
            const out = { error: "Workflow engine not initialized" };
            emitResult(callId, "workflow.daily-briefing.resume", false, out);
            return out;
          }
          deadline?.suspend();
          try {
            if (context.approved) {
              const { approved } = await this.deps.approvalGate.requireApproval({
                sessionId,
                engine: "mastra",
                toolName: "apple.notes.create",
                riskLevel: "medium",
                summary: `Approve saving Daily Briefing (run ${context.runId}) to Apple Notes${context.customTitle ? ` as "${context.customTitle}"` : ""}`,
                payload: {
                  workflowId: "daily-briefing",
                  runId: context.runId,
                  customTitle: context.customTitle,
                },
                scope: `daily-briefing:${context.runId}`,
                signal,
              });
              if (!approved || signal?.aborted) {
                const denied = {
                  denied: true,
                  reason: signal?.aborted
                    ? "Turn aborted before approval completed"
                    : "Rejected by user approval gate",
                };
                emitResult(callId, "workflow.daily-briefing.resume", false, denied);
                return denied;
              }
            }

            const res = await this.deps.workflowEngine.resumeWorkflow(
              "daily-briefing",
              context.runId,
              "save-to-notes",
              { approved: context.approved, customTitle: context.customTitle },
            );
            emitResult(callId, "workflow.daily-briefing.resume", true, res);
            return res;
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "workflow.daily-briefing.resume", false, out);
            return out;
          } finally {
            cleanupToolPart(callId);
            deadline?.resume();
          }
        },
      }),

      workflow_run_workspace_audit: createTool({
        id: "workflow_run_workspace_audit",
        description:
          "Run the Mastra Workspace Audit workflow to inspect repository structure, Git status, and README and produce an architecture audit report.",
        inputSchema: z.object({
          workspacePath: z.string().optional(),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("workflow.workspace-audit", {
            workspacePath: context.workspacePath ?? "default",
          });
          if (!this.deps.workflowEngine) {
            const out = { error: "Workflow engine not initialized" };
            emitResult(callId, "workflow.workspace-audit", false, out);
            return out;
          }
          deadline?.suspend();
          try {
            const res = await this.deps.workflowEngine.startWorkflow("workspace-audit", {
              workspacePath: context.workspacePath,
              modelTier,
            });
            emitResult(callId, "workflow.workspace-audit", true, res);
            return res;
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "workflow.workspace-audit", false, out);
            return out;
          } finally {
            cleanupToolPart(callId);
            deadline?.resume();
          }
        },
      }),

      rag_search_knowledge: createTool({
        id: "rag_search_knowledge",
        description:
          "Search the local @mastra/rag pgvector knowledge base for relevant document chunks using hybrid semantic + keyword retrieval.",
        inputSchema: z.object({
          query: z.string().min(1).describe("Natural language query or technical keywords"),
          topK: z.number().int().min(1).max(15).default(6),
          sourcePrefix: z.string().optional().describe("Optional file path prefix filter"),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("rag.search", {
            query: context.query,
            topK: context.topK,
          });
          if (!this.deps.ragEngine) {
            const out = { error: "RAG engine not initialized" };
            emitResult(callId, "rag.search", false, out);
            return out;
          }
          try {
            const results = await this.deps.ragEngine.query({
              query: context.query,
              topK: context.topK,
              sourcePrefix: context.sourcePrefix,
            });
            const out = {
              count: results.length,
              chunks: results.map((r) => ({
                title: r.title,
                source: r.source,
                chunkIndex: r.chunkIndex,
                similarity: r.similarity,
                content: r.content,
              })),
            };
            emitResult(callId, "rag.search", true, out);
            return out;
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "rag.search", false, out);
            return out;
          }
        },
      }),

      rag_ingest_path: createTool({
        id: "rag_ingest_path",
        description:
          "Index a local file or directory (Markdown, docs, code, JSON, etc.) into the @mastra/rag pgvector knowledge base.",
        inputSchema: z.object({
          path: z.string().min(1).describe("Absolute path to a local file or directory"),
          recursive: z.boolean().default(true),
          maxFiles: z.number().int().min(1).max(200).default(50),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("rag.ingest_path", {
            path: context.path,
            recursive: context.recursive,
          });
          if (!this.deps.ragEngine) {
            const out = { error: "RAG engine not initialized" };
            emitResult(callId, "rag.ingest_path", false, out);
            return out;
          }
          deadline?.suspend();
          try {
            const res = await this.deps.ragEngine.ingestPath({
              targetPath: context.path,
              recursive: context.recursive,
              maxFiles: context.maxFiles,
            });
            emitResult(callId, "rag.ingest_path", true, {
              indexedCount: res.indexedCount,
              skippedCount: res.skippedCount,
              failedCount: res.failedCount,
              totalChunks: res.totalChunks,
            });
            return res;
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "rag.ingest_path", false, out);
            return out;
          } finally {
            cleanupToolPart(callId);
            deadline?.resume();
          }
        },
      }),

      rag_list_documents: createTool({
        id: "rag_list_documents",
        description:
          "List documents currently indexed in the local @mastra/rag pgvector knowledge base along with total chunk counts.",
        inputSchema: z.object({
          limit: z.number().int().min(1).max(100).default(30),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("rag.list_documents", { limit: context.limit });
          if (!this.deps.ragEngine) {
            const out = { error: "RAG engine not initialized" };
            emitResult(callId, "rag.list_documents", false, out);
            return out;
          }
          try {
            const [stats, docs] = await Promise.all([
              this.deps.ragEngine.getStats(),
              this.deps.ragEngine.listDocuments(context.limit),
            ]);
            const out = {
              stats,
              documents: docs.map((d) => ({
                id: d.id,
                title: d.title,
                source: d.source,
                docType: d.docType,
                chunkCount: d.chunkCount,
                updatedAt: d.updatedAt,
              })),
            };
            emitResult(callId, "rag.list_documents", true, out);
            return out;
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "rag.list_documents", false, out);
            return out;
          }
        },
      }),

      network_collaborate: createTool({
        id: "network_collaborate",
        description:
          "Delegate a complex task to the Mastra Agent Network (Research Agent + Workspace Agent + Writer Agent) for multi-agent collaboration with OTel tracing and automatic quality evaluation.",
        inputSchema: z.object({
          task: z.string().min(1).describe("Detailed collaborative goal for the specialist agent network"),
        }),
        execute: async ({ context }) => {
          const callId = emitCall("network.collaborate", {
            task: context.task.slice(0, 120),
          });
          if (!this.deps.networkEngine) {
            const out = { error: "Agent Network engine not initialized" };
            emitResult(callId, "network.collaborate", false, out);
            return out;
          }
          deadline?.suspend();
          try {
            const res = await this.deps.networkEngine.runTask({
              task: context.task,
              modelTier,
            });
            emitResult(callId, "network.collaborate", true, {
              delegatedAgents: res.delegatedAgents,
              durationMs: res.durationMs,
              overallScore: res.evaluation.scores.overall,
            });
            return {
              finalAnswer: res.finalAnswer,
              delegatedAgents: res.delegatedAgents,
              durationMs: res.durationMs,
              evalScores: res.evaluation.scores,
              traceId: res.traceId,
            };
          } catch (err) {
            const out = { error: err instanceof Error ? err.message : String(err) };
            emitResult(callId, "network.collaborate", false, out);
            return out;
          } finally {
            cleanupToolPart(callId);
            deadline?.resume();
          }
        },
      }),
    };
  }

  private buildMCPCoreTools(
    sessionId: string,
    signal?: AbortSignal,
    deadline?: TurnDeadline,
  ): Record<string, CoreTool> {
    const mcpToolDefs = this.deps.mcpRegistry.listTools();
    const aiTools: Record<string, CoreTool> = {};
    for (const def of mcpToolDefs) {
      const safeName = def.name.replace(/[^a-zA-Z0-9_-]/g, "_");
      aiTools[safeName] = tool({
        description: def.description,
        parameters: jsonSchema<Record<string, unknown>>(
          (def.inputSchema && Object.keys(def.inputSchema).length > 0
            ? def.inputSchema
            : { type: "object", properties: {} }) as Parameters<typeof jsonSchema>[0],
        ),
        execute: async (args) => {
          return this.executeMCPTool(sessionId, def.name, args ?? {}, signal, deadline);
        },
      });
    }
    return aiTools;
  }

  /**
   * Executes an MCP tool on behalf of Chat Mode, enforcing `ApprovalGate` for mutating/high-risk tools.
   *
   * The turn's idle deadline is suspended for the whole call: the approval
   * wait has its own expiry, and slow tools (image.generate runs minutes
   * under IMAGEGEN_TIMEOUT_MS) must not abort the stream through
   * MLX_TIMEOUT_MS — the tool's own budget governs them.
   */
  async executeMCPTool(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    deadline?: TurnDeadline,
  ): Promise<unknown> {
    const callId = crypto.randomUUID();
    this.emitMastraToolStarted(sessionId, callId, toolName, args);
    deadline?.suspend();
    try {
      const def = this.deps.mcpRegistry.listTools().find((t) => t.name === toolName);
      if (def && def.riskLevel !== "low") {
        const { approved } = await this.deps.approvalGate.requireApproval({
          sessionId,
          engine: "mastra",
          toolName,
          riskLevel: def.riskLevel,
          summary: `Execute MCP tool "${toolName}" with args: ${JSON.stringify(args).slice(0, 180)}`,
          payload: { args },
          scope: buildApprovalScope(args),
          signal,
        });

        if (!approved || signal?.aborted) {
          const deniedResult = {
            denied: true,
            reason: signal?.aborted
              ? "Turn aborted before the tool could run"
              : "Rejected by user approval gate",
          };
          this.emitMastraToolResult(sessionId, callId, toolName, false, deniedResult);
          return deniedResult;
        }
      }

      try {
        const result = await this.deps.mcpRegistry.invokeTool(toolName, args);
        // The UI/SSE part and the persisted transcript keep the full result
        // (image cards need the inline base64), but the value returned to the
        // model is condensed: feeding megabytes of base64 back into the
        // prompt produced 1.6M-token prefill requests that OOM'd the MLX
        // server and killed its generation thread.
        this.emitMastraToolResult(sessionId, callId, toolName, true, result);
        return condenseToolResultForModel(result);
      } catch (err) {
        const errorPayload = { error: err instanceof Error ? err.message : String(err) };
        this.emitMastraToolResult(sessionId, callId, toolName, false, errorPayload);
        throw err;
      }
    } finally {
      this.mastraToolParts.delete(`${sessionId}:${callId}`);
      deadline?.resume();
    }
  }
}
