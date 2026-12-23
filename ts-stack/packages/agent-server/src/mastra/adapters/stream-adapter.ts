import type { ChunkType } from "@mastra/core/stream";
import {
  type AskUserAnswer,
  type AskUserSuspendPayload,
  askUserTool,
  formatQuestionAnswer,
  validateToolInput,
} from "@mastra/core/tools";
import type { RunPhase, TranscriptPart } from "@matrix-agent/shared-types";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import { ModelDegenerationError, RepetitionGuard } from "../../streaming/degeneration-guard.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type {
  GuardrailTripwireInfo,
  MatrixGuardrailsEngine,
} from "../processors/mastra-guardrails.ts";
import type { ToolPartEmitter } from "../tools/chat-tools.ts";
import { readQuestion } from "../tools/question-tool.ts";
import { DsmlStreamFilter } from "./dsml-filter.ts";
import {
  type NormalizedFile,
  type NormalizedSource,
  normalizeMastraStreamChunk,
} from "./stream-chunks.ts";

export type PendingToolPause =
  | PendingToolApproval
  | {
      runId: string;
      toolCallId: string;
      question: AskUserSuspendPayload;
    };

export interface PendingToolApproval {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export type CollectedSource = NormalizedSource;
export type CollectedFile = NormalizedFile;

/**
 * Tracks live tool parts emitted to `SSEEventBus` across Mastra turns,
 * internal tools (memory/RAG/workflow/network), and PUP auto-image calls.
 */
export class MatrixToolPartEmitter implements ToolPartEmitter {
  private readonly toolParts = new Map<
    string,
    { messageId: string; part: Extract<TranscriptPart, { kind: "tool" }> }
  >();

  constructor(private readonly bus: SSEEventBus) {}

  emitToolStarted(
    sessionId: string,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): void {
    const messageId = this.bus.getActiveStream(sessionId)?.messageId ?? `mastra-${sessionId}`;
    const part: Extract<TranscriptPart, { kind: "tool" }> = {
      kind: "tool",
      partId: callId,
      callId,
      toolName,
      args,
      status: "running",
      startedAt: new Date().toISOString(),
    };
    this.toolParts.set(`${sessionId}:${callId}`, { messageId, part });
    this.bus.emit(sessionId, "message.part.started", { messageId, part });
  }

  emitToolResult(
    sessionId: string,
    callId: string,
    toolName: string,
    ok: boolean,
    result: unknown,
  ): void {
    const key = `${sessionId}:${callId}`;
    const context = this.toolParts.get(key);
    const messageId =
      context?.messageId ?? this.bus.getActiveStream(sessionId)?.messageId ?? `mastra-${sessionId}`;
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
    this.bus.emit(sessionId, "message.part.updated", { messageId, part });
    this.toolParts.delete(key);
  }

  deleteToolPart(sessionId: string, callId: string): void {
    this.toolParts.delete(`${sessionId}:${callId}`);
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of Array.from(this.toolParts.keys())) {
      if (key.startsWith(prefix)) {
        this.toolParts.delete(key);
      }
    }
  }
}

export interface MastraTurnStreamAdapterOptions {
  sessionId: string;
  assistantMessageId: string;
  pupAutoImage: boolean;
  bus: SSEEventBus;
  toolEmitter: MatrixToolPartEmitter;
  mcpHub: MatrixMCPHub;
  memoryEngine: MatrixMemoryEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
  deadline: TurnDeadline;
  firstTokenTimeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Single event-translation layer from Mastra `fullStream` chunks to Matrix SSE
 * transcript parts (`message.part.started` / `.delta` / `.updated`), tool
 * lifecycle tracking, Observational Memory events, and guardrail tripwires.
 */
export class MastraTurnStreamAdapter {
  fullText = "";
  fullReasoning = "";
  stepCount = 0;
  finishReason: string | undefined;
  tripwireInfo: GuardrailTripwireInfo | undefined;
  streamError: unknown = null;
  readonly collectedSources: CollectedSource[] = [];
  readonly collectedFiles: CollectedFile[] = [];

  private textStarted = false;
  private reasoningStarted = false;
  private currentPhase: RunPhase = "thinking";

  /**
   * Caption produced by the PUP auto-image model. Some local VLM chat
   * templates classify PUP's plain caption as a reasoning channel, so accept
   * either channel as the image prompt.
   */
  get autoImageCaption(): string {
    return this.fullText.trim() || this.fullReasoning.trim();
  }

  private readonly textPartId: string;
  private readonly reasoningPartId: string;
  private readonly activeToolCalls = new Map<string, { toolName: string; startedAt: string }>();
  private readonly questionReplies = new Map<string, AskUserAnswer>();
  private readonly textGuard = new RepetitionGuard();
  private readonly reasoningGuard = new RepetitionGuard();
  private delegatedFallbackText: string | undefined;

  constructor(private readonly opts: MastraTurnStreamAdapterOptions) {
    // Local model loading can block agent.stream() before any metadata arrives.
    if (opts.firstTokenTimeoutMs !== undefined) opts.deadline.touch(opts.firstTokenTimeoutMs);
    this.textPartId = `${opts.assistantMessageId}:text`;
    this.reasoningPartId = `${opts.assistantMessageId}:reasoning`;
  }

  /**
   * Consumes one Mastra stream pass and returns any pending native
   * approval and question suspensions encountered in that pass.
   */
  /** Associates the submitted answer with its suspension before resumeStream. */
  recordQuestionReply(toolCallId: string, reply: AskUserAnswer): void {
    this.questionReplies.set(toolCallId, reply);
  }

  async consumePass(stream: AsyncIterable<unknown>): Promise<PendingToolPause[]> {
    const pendingPauses: PendingToolPause[] = [];
    const {
      sessionId,
      assistantMessageId,
      pupAutoImage,
      bus,
      toolEmitter,
      mcpHub,
      memoryEngine,
      guardrailsEngine,
      deadline,
      signal,
    } = this.opts;

    const dsmlFilter = new DsmlStreamFilter();
    const appendText = (delta: string) => {
      if (!delta) return;
      this.fullText += delta;
      const verdict = this.textGuard.observe(delta);
      if (verdict.tripped) {
        this.fullText = this.fullText.slice(0, verdict.cleanLength);
        throw new ModelDegenerationError(verdict.preview);
      }
      // Auto-image captions are internal model inputs.
      if (!pupAutoImage) this.emitTextDelta(delta);
    };
    let awaitingOutput = true;
    try {
      for await (const rawPart of stream) {
        const part = rawPart as ChunkType<any>;
        if (signal?.aborted) break;

        // Translate & record Observational Memory `data-om-*` chunks via @mastra/core/memory/om-events
        memoryEngine.omEvents?.processChunk(part, sessionId);

        const event = normalizeMastraStreamChunk(part);
        // MLX sends an empty role delta before prefill. Keep the longer budget
        // across stream metadata until the model produces actual output.
        if (event?.kind === "step-start") awaitingOutput = true;
        else if (
          ((event?.kind === "text-delta" || event?.kind === "reasoning-delta") &&
            event.text.length > 0) ||
          event?.kind === "tool-call" ||
          event?.kind === "step-finish" ||
          part.type === "tool-call-delta"
        )
          awaitingOutput = false;
        deadline.touch(awaitingOutput ? this.opts.firstTokenTimeoutMs : undefined);
        if (!event) continue;

        switch (event.kind) {
          case "text-delta": {
            appendText(dsmlFilter.push(event.text));
            break;
          }

          case "reasoning-delta": {
            this.fullReasoning += event.text;
            const reasoningVerdict = this.reasoningGuard.observe(event.text);
            if (reasoningVerdict.tripped) {
              this.fullReasoning = this.fullReasoning.slice(0, reasoningVerdict.cleanLength);
              throw new ModelDegenerationError(reasoningVerdict.preview);
            }
            if (pupAutoImage) break;
            if (!this.reasoningStarted) {
              this.reasoningStarted = true;
              bus.emit(sessionId, "message.part.started", {
                messageId: assistantMessageId,
                part: { kind: "reasoning", partId: this.reasoningPartId, text: "" },
              });
            }
            bus.emit(sessionId, "message.part.delta", {
              messageId: assistantMessageId,
              partId: this.reasoningPartId,
              kind: "reasoning",
              delta: event.text,
            });
            break;
          }

          case "tool-call": {
            if (pupAutoImage) break;
            const native = event.toolName === askUserTool.id;
            const prompt = native ? readQuestion(event.args) : undefined;
            // The beforeToolCall hook returns invalid prompts to the model.
            // Do not show those attempts as pending or cancelled cards.
            if (native && !prompt) break;
            if (native && this.activeToolCalls.has(event.toolCallId)) break;
            const name = prompt
              ? "question"
              : (mcpHub.resolveToolName?.(event.toolName) ?? event.toolName);
            if (!this.activeToolCalls.has(event.toolCallId)) {
              this.activeToolCalls.set(event.toolCallId, {
                toolName: name,
                startedAt: new Date().toISOString(),
              });
              deadline.suspend();
            }
            toolEmitter.emitToolStarted(
              sessionId,
              event.toolCallId,
              name,
              prompt
                ? {
                    questions: [{ ...prompt, multiple: prompt.selectionMode === "multi_select" }],
                  }
                : event.args,
            );
            this.emitStatus("tool_running", { toolCallId: event.toolCallId, toolName: name });
            break;
          }

          case "tool-suspended": {
            if (event.toolName !== askUserTool.id) break;
            const payload = validateToolInput(askUserTool.suspendSchema, event.data);
            if (payload.error) throw new Error(payload.error.message);
            if (!event.runId || !event.toolCallId)
              throw new Error("Missing question suspension identity");
            if (!this.activeToolCalls.has(event.toolCallId)) {
              this.activeToolCalls.set(event.toolCallId, {
                toolName: "question",
                startedAt: new Date().toISOString(),
              });
              deadline.suspend();
              // Mastra does not replay `tool-call` when a later round surfaces
              // a suspension from resumeStream; emit the native question card
              // directly from the canonical suspend payload.
              toolEmitter.emitToolStarted(sessionId, event.toolCallId, "question", {
                questions: [
                  {
                    ...payload.data,
                    multiple: payload.data.selectionMode === "multi_select",
                  },
                ],
              });
            }
            this.emitStatus(
              "tool_running",
              { toolCallId: event.toolCallId, toolName: "question" },
              true,
            );
            pendingPauses.push({
              runId: event.runId,
              toolCallId: event.toolCallId,
              question: payload.data,
            });
            break;
          }

          case "tool-resumed": {
            // Native signal that the suspended question call resumed; mark its
            // card answered immediately instead of waiting for all sibling
            // tool-results emitted at the end of a parallel batch.
            if (
              event.toolName !== askUserTool.id ||
              event.resumeKind !== "suspension" ||
              !this.activeToolCalls.has(event.toolCallId)
            )
              break;
            this.activeToolCalls.delete(event.toolCallId);
            deadline.resume();
            const reply = this.questionReplies.get(event.toolCallId);
            this.questionReplies.delete(event.toolCallId);
            if (reply !== undefined) {
              toolEmitter.emitToolResult(
                sessionId,
                event.toolCallId,
                "question",
                true,
                formatQuestionAnswer(reply),
              );
            }
            this.syncToolPhase();
            break;
          }

          case "tool-approval": {
            if (pupAutoImage) break;
            const { approval } = event;
            const canonicalToolName =
              mcpHub.resolveToolName?.(approval.toolName) ?? approval.toolName;
            if (!this.activeToolCalls.has(approval.toolCallId)) {
              this.activeToolCalls.set(approval.toolCallId, {
                toolName: canonicalToolName,
                startedAt: new Date().toISOString(),
              });
              deadline.suspend();
              toolEmitter.emitToolStarted(
                sessionId,
                approval.toolCallId,
                canonicalToolName,
                approval.args,
              );
              this.emitStatus("tool_running", {
                toolCallId: approval.toolCallId,
                toolName: canonicalToolName,
              });
            }
            if (
              approval.runId &&
              !pendingPauses.some((item) => item.toolCallId === approval.toolCallId)
            ) {
              pendingPauses.push({
                runId: approval.runId,
                toolCallId: approval.toolCallId,
                toolName: canonicalToolName,
                args: approval.args,
              });
            }
            break;
          }

          case "tool-result": {
            if (pupAutoImage) break;
            const native = event.toolName === askUserTool.id;
            this.questionReplies.delete(event.toolCallId);
            if (this.activeToolCalls.delete(event.toolCallId)) deadline.resume();
            else if (native) break;
            const name = native
              ? "question"
              : (mcpHub.resolveToolName?.(event.toolName) ?? event.toolName);
            let output = event.result;
            let failed = event.failed;
            if (native && output && typeof output === "object") {
              failed ||= "isError" in output && output.isError === true;
              if ("content" in output && typeof output.content === "string") {
                output = output.content.replace(/^User answered: /, "");
              }
            }
            toolEmitter.emitToolResult(sessionId, event.toolCallId, name, !failed, output);
            toolEmitter.deleteToolPart(sessionId, event.toolCallId);
            if (name === "delegate_opencode" && !failed && output && typeof output === "object") {
              const delegatedText =
                "text" in output && typeof output.text === "string" && output.text.trim()
                  ? output.text.trim()
                  : "error" in output && typeof output.error === "string" && output.error.trim()
                    ? output.error.trim()
                    : undefined;
              if (delegatedText) {
                this.delegatedFallbackText = delegatedText;
              }
            }
            this.syncToolPhase();
            break;
          }

          case "step-start":
            this.stepCount += 1;
            // A new inference round (including the one after a tool result)
            // starts in the thinking phase before the first token arrives.
            if (!this.activeToolCalls.size)
              this.emitStatus("thinking", undefined, this.stepCount === 1);
            break;

          case "step-finish":
            if (event.finishReason) {
              this.finishReason = event.finishReason;
            }
            break;

          case "source":
            this.collectedSources.push(event.source);
            break;

          case "file":
            this.collectedFiles.push(event.file);
            break;

          case "tripwire": {
            this.tripwireInfo = event.tripwire;
            guardrailsEngine?.recordEvent({
              phase: this.textStarted ? "output" : "input",
              kind: "tripwire",
              processorId: this.tripwireInfo.processorId,
              sessionId,
              reason: this.tripwireInfo.reason,
              retry: this.tripwireInfo.retry,
              metadata: this.tripwireInfo.metadata,
            });
            // Surface a clear notice to the user if a non-retrying tripwire halted generation
            if (!pupAutoImage && !this.tripwireInfo.retry && !this.fullText.trim()) {
              const notice = `[Guardrail Blocked (${this.tripwireInfo.processorId})]: ${this.tripwireInfo.reason}`;
              this.fullText = notice;
              this.emitTextDelta(notice);
            }
            break;
          }

          case "error":
            if (!signal?.aborted) {
              this.streamError = event.error;
            }
            break;
        }

        if (event.kind === "error") break;
      }

      appendText(dsmlFilter.flush());

      if (
        pendingPauses.length === 0 &&
        !this.streamError &&
        !pupAutoImage &&
        !this.fullText.trim() &&
        this.delegatedFallbackText
      ) {
        const fallback = this.delegatedFallbackText;
        this.delegatedFallbackText = undefined;
        this.fullText = fallback;
        this.emitTextDelta(fallback);
      }
    } catch (err) {
      if (!signal?.aborted) {
        this.streamError = err;
      }
    }

    return pendingPauses;
  }

  /** Marks a suspended tool call as rejected by the approval gate. */
  recordApprovalDenied(approval: PendingToolApproval, reason: string): void {
    const { sessionId, deadline, toolEmitter } = this.opts;
    if (this.activeToolCalls.delete(approval.toolCallId)) {
      deadline.resume();
    }
    toolEmitter.emitToolResult(sessionId, approval.toolCallId, approval.toolName, false, {
      denied: true,
      reason,
    });
    toolEmitter.deleteToolPart(sessionId, approval.toolCallId);
    this.syncToolPhase();
  }

  /** Balances any suspended deadline counters and emits final text/reasoning snapshots. */
  finalizeParts(): void {
    const { sessionId, assistantMessageId, bus, deadline, toolEmitter } = this.opts;
    this.questionReplies.clear();
    for (const callId of this.activeToolCalls.keys()) {
      deadline.resume();
      toolEmitter.deleteToolPart(sessionId, callId);
    }
    this.activeToolCalls.clear();

    // Mastra can close fullStream normally on abort without an error chunk.
    // Explicit stops belong to the stopped-turn finalizer.
    if (deadline.aborted && !this.opts.signal?.aborted) {
      this.streamError = new Error("模型响应超时，请检查模型服务后重试。", {
        cause: deadline.signal.reason,
      });
    }

    // Emit final snapshots whenever a part was started — including an empty
    // text after a degeneration trim, so the client's streamed garbage is
    // replaced by the authoritative clean snapshot.
    if (this.textStarted) {
      bus.emit(sessionId, "message.part.updated", {
        messageId: assistantMessageId,
        part: { kind: "text", partId: this.textPartId, text: this.fullText },
      });
    }
    if (this.reasoningStarted) {
      bus.emit(sessionId, "message.part.updated", {
        messageId: assistantMessageId,
        part: { kind: "reasoning", partId: this.reasoningPartId, text: this.fullReasoning },
      });
    }
  }

  private syncToolPhase(): void {
    const remaining = Array.from(this.activeToolCalls).at(-1);
    if (!remaining) this.emitStatus("thinking");
    else
      this.emitStatus("tool_running", {
        toolCallId: remaining[0],
        toolName: remaining[1].toolName,
      });
  }

  private emitStatus(
    phase: RunPhase,
    extra?: { toolCallId?: string; toolName?: string },
    force = false,
  ): void {
    if (!force && this.currentPhase === phase && !extra?.toolCallId) return;
    this.currentPhase = phase;
    const { sessionId, assistantMessageId, bus } = this.opts;
    bus.emit(sessionId, "message.status", {
      messageId: assistantMessageId,
      phase,
      startedAt:
        (extra?.toolCallId && this.activeToolCalls.get(extra.toolCallId)?.startedAt) ||
        new Date().toISOString(),
      ...(extra?.toolCallId ? { toolCallId: extra.toolCallId } : {}),
      ...(extra?.toolName ? { toolName: extra.toolName } : {}),
    });
  }

  private emitTextDelta(delta: string): void {
    const { sessionId, assistantMessageId, bus } = this.opts;
    this.emitStatus("answering");
    if (!this.textStarted) {
      this.textStarted = true;
      bus.emit(sessionId, "message.part.started", {
        messageId: assistantMessageId,
        part: { kind: "text", partId: this.textPartId, text: "" },
      });
    }
    bus.emit(sessionId, "message.part.delta", {
      messageId: assistantMessageId,
      partId: this.textPartId,
      kind: "text",
      delta,
    });
  }
}
