import type { ChunkType } from "@mastra/core/stream";
import type { TranscriptPart } from "@matrix-agent/shared-types";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type {
  GuardrailTripwireInfo,
  MatrixGuardrailsEngine,
} from "../../guardrails/mastra-guardrails.ts";
import type { MatrixMCPHub } from "../../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../../memory/mastra-memory.ts";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import type { ToolPartEmitter } from "../tools/chat-tools.ts";
import { ModelDegenerationError, RepetitionGuard } from "../../streaming/degeneration-guard.ts";

export interface PendingToolApproval {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface CollectedSource {
  id?: string;
  sourceType?: string;
  title?: string;
  url?: string;
}

export interface CollectedFile {
  mimeType?: string;
}

/**
 * Wraps any `AsyncIterable` so every yielded chunk refreshes the turn's idle
 * `TurnDeadline` and stops immediately once `signal` aborts.
 */
export function wrapTurnStream<T>(
  source: AsyncIterable<T>,
  deadline: TurnDeadline,
  signal: AbortSignal | undefined,
): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      for await (const item of source) {
        deadline.touch();
        if (signal?.aborted) break;
        yield item;
      }
    },
  };
}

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
    const messageId =
      this.bus.getActiveStream(sessionId)?.messageId ?? `mastra-${sessionId}`;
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
      context?.messageId ??
      this.bus.getActiveStream(sessionId)?.messageId ??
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
  private readonly textPartId: string;
  private readonly reasoningPartId: string;
  private readonly activeToolCalls = new Set<string>();
  private readonly textGuard = new RepetitionGuard();
  private readonly reasoningGuard = new RepetitionGuard();

  constructor(private readonly opts: MastraTurnStreamAdapterOptions) {
    this.textPartId = `${opts.assistantMessageId}:text`;
    this.reasoningPartId = `${opts.assistantMessageId}:reasoning`;
  }

  /**
   * Consumes one Mastra stream pass and returns any pending native
   * `tool-call-approval` suspensions encountered in that pass.
   */
  async consumePass(stream: AsyncIterable<unknown>): Promise<PendingToolApproval[]> {
    const pendingApprovals: PendingToolApproval[] = [];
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

    try {
      for await (const rawPart of stream) {
        const part = rawPart as ChunkType<any>;
        deadline.touch();
        if (signal?.aborted) break;

        // Translate & record Observational Memory `data-om-*` chunks via @mastra/core/memory/om-events
        memoryEngine.processOmStreamChunk?.(part, sessionId);

        if (part.type === "text-delta") {
          this.fullText += part.payload.text;
          // Abort on model degeneration instead of streaming repetition garbage.
          const verdict = this.textGuard.observe(part.payload.text);
          if (verdict.tripped) {
            this.fullText = this.fullText.slice(0, verdict.cleanLength);
            throw new ModelDegenerationError(verdict.preview);
          }
          // In auto-image mode PUP's caption is an internal model input,
          // not an assistant answer. Keep it out of the live transcript.
          if (pupAutoImage) continue;
          this.emitTextDelta(part.payload.text);
        } else if (part.type === "reasoning-delta") {
          this.fullReasoning += part.payload.text;
          const reasoningVerdict = this.reasoningGuard.observe(part.payload.text);
          if (reasoningVerdict.tripped) {
            this.fullReasoning = this.fullReasoning.slice(0, reasoningVerdict.cleanLength);
            throw new ModelDegenerationError(reasoningVerdict.preview);
          }
          if (pupAutoImage) continue;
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
            delta: part.payload.text,
          });
        } else if (part.type === "tool-call" && !pupAutoImage) {
          const canonicalToolName =
            mcpHub.resolveToolName?.(part.payload.toolName) ?? part.payload.toolName;
          const toolArgs =
            typeof part.payload.args === "object" && part.payload.args !== null
              ? (part.payload.args as Record<string, unknown>)
              : {};
          if (!this.activeToolCalls.has(part.payload.toolCallId)) {
            this.activeToolCalls.add(part.payload.toolCallId);
            deadline.suspend();
          }
          toolEmitter.emitToolStarted(
            sessionId,
            part.payload.toolCallId,
            canonicalToolName,
            toolArgs,
          );
        } else if (part.type === "tool-call-approval" && !pupAutoImage) {
          const payload = part.payload as {
            runId?: string;
            toolCallId?: string;
            toolName?: string;
            args?: Record<string, unknown>;
          };
          const canonicalToolName =
            mcpHub.resolveToolName?.(String(payload.toolName ?? "")) ??
            String(payload.toolName ?? "");
          const toolCallId = String(payload.toolCallId ?? crypto.randomUUID());
          const toolArgs =
            typeof payload.args === "object" && payload.args !== null
              ? (payload.args as Record<string, unknown>)
              : {};
          if (!this.activeToolCalls.has(toolCallId)) {
            this.activeToolCalls.add(toolCallId);
            deadline.suspend();
            toolEmitter.emitToolStarted(sessionId, toolCallId, canonicalToolName, toolArgs);
          }
          const approvalRunId = String(
            payload.runId ?? (part as { runId?: string }).runId ?? "",
          );
          if (
            approvalRunId &&
            !pendingApprovals.some((item) => item.toolCallId === toolCallId)
          ) {
            pendingApprovals.push({
              runId: approvalRunId,
              toolCallId,
              toolName: canonicalToolName,
              args: toolArgs,
            });
          }
        } else if (part.type === "tool-result" && !pupAutoImage) {
          const canonicalToolName =
            mcpHub.resolveToolName?.(part.payload.toolName) ?? part.payload.toolName;
          if (this.activeToolCalls.delete(part.payload.toolCallId)) {
            deadline.resume();
          }
          toolEmitter.emitToolResult(
            sessionId,
            part.payload.toolCallId,
            canonicalToolName,
            !part.payload.isError &&
              !(
                part.payload.result &&
                typeof part.payload.result === "object" &&
                "ok" in part.payload.result &&
                part.payload.result.ok === false
              ),
            part.payload.result,
          );
          toolEmitter.deleteToolPart(sessionId, part.payload.toolCallId);
        } else if (part.type === "step-start") {
          this.stepCount += 1;
        } else if (part.type === "step-finish" || part.type === "finish") {
          const payload = part.payload as { stepResult?: { reason?: string } };
          if (payload?.stepResult?.reason) {
            this.finishReason = payload.stepResult.reason;
          }
        } else if (part.type === "source") {
          const payload = part.payload as CollectedSource;
          this.collectedSources.push({
            ...(payload.id ? { id: payload.id } : {}),
            ...(payload.sourceType ? { sourceType: payload.sourceType } : {}),
            ...(payload.title ? { title: payload.title } : {}),
            ...(payload.url ? { url: payload.url } : {}),
          });
        } else if (part.type === "file") {
          const payload = part.payload as CollectedFile;
          this.collectedFiles.push({
            ...(payload.mimeType ? { mimeType: payload.mimeType } : {}),
          });
        } else if (part.type === "tripwire") {
          const payload = part.payload as {
            reason?: string;
            processorId?: string;
            retry?: boolean;
            metadata?: unknown;
          };
          this.tripwireInfo = {
            reason: payload.reason ?? "Blocked by Mastra guardrail processor",
            processorId: payload.processorId ?? "guardrail-processor",
            ...(payload.retry !== undefined ? { retry: payload.retry } : {}),
            ...(payload.metadata !== undefined ? { metadata: payload.metadata } : {}),
          };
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
        } else if (part.type === "error") {
          if (!signal?.aborted) {
            this.streamError = part.payload.error;
          }
          break;
        }
      }
    } catch (err) {
      if (!signal?.aborted) {
        this.streamError = err;
      }
    }

    return pendingApprovals;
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
  }

  /** Balances any suspended deadline counters and emits final text/reasoning snapshots. */
  finalizeParts(): void {
    const { sessionId, assistantMessageId, bus, deadline, toolEmitter } = this.opts;
    for (const callId of this.activeToolCalls) {
      deadline.resume();
      toolEmitter.deleteToolPart(sessionId, callId);
    }
    this.activeToolCalls.clear();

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

  private emitTextDelta(delta: string): void {
    const { sessionId, assistantMessageId, bus } = this.opts;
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
