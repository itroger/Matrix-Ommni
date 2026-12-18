import { type ChunkType, smoothStream } from "@mastra/core/stream";
import type { ApprovalGate } from "../approval/gate.ts";
import { buildApprovalScope } from "../mastra/adapters/message-adapter.ts";
import type {
  MastraTurnStreamAdapter,
  PendingToolApproval,
} from "../mastra/adapters/stream-adapter.ts";
import type { MatrixMCPHub } from "../mastra/mcp/mastra-mcp.ts";

export interface StreamSmoothingOptions {
  delayInMs: number;
  chunking: "word" | "line";
}

export interface ManagedTurnStreamResult {
  fullStream: AsyncIterable<unknown>;
  totalUsage: Promise<any>;
  usage: Promise<any>;
  tripwire?: {
    reason: string;
    processorId?: string;
    retry?: boolean;
    metadata?: unknown;
  };
}

export interface ManagedTurnAgent {
  approveToolCall(options: Record<string, unknown>): Promise<ManagedTurnStreamResult>;
  declineToolCall(options: Record<string, unknown>): Promise<ManagedTurnStreamResult>;
}

function withSmoothing(
  result: ManagedTurnStreamResult,
  smoothing: StreamSmoothingOptions,
): AsyncIterable<unknown> {
  const smoothed = (result.fullStream as unknown as ReadableStream<ChunkType<any>>).pipeThrough(
    smoothStream({
      delayInMs: smoothing.delayInMs,
      chunking: smoothing.chunking,
    }) as unknown as TransformStream<ChunkType<any>, ChunkType<any>>,
  );
  return {
    async *[Symbol.asyncIterator]() {
      const reader = smoothed.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  };
}

const MAX_APPROVAL_RESUMES = 10;

/**
 * Consumes one or more Mastra stream passes, pausing for native tool approvals
 * and resuming with `approveToolCall` / `declineToolCall` until no suspensions
 * remain or the turn is aborted.
 */
export async function consumeStreamWithApprovals(args: {
  agent: ManagedTurnAgent;
  initialResult: ManagedTurnStreamResult;
  baseStreamOptions: Record<string, unknown>;
  streamAdapter: Pick<MastraTurnStreamAdapter, "consumePass" | "recordApprovalDenied">;
  approvalGate: Pick<ApprovalGate, "requireApproval">;
  mcpHub: Pick<MatrixMCPHub, "getTool">;
  sessionId: string;
  signal?: AbortSignal;
  smoothing?: StreamSmoothingOptions;
}): Promise<ManagedTurnStreamResult> {
  const { agent, baseStreamOptions, streamAdapter, approvalGate, mcpHub, sessionId, signal } = args;
  let result = args.initialResult;

  for (let approvalPass = 0; approvalPass <= MAX_APPROVAL_RESUMES; approvalPass++) {
    const turnStream = args.smoothing ? withSmoothing(result, args.smoothing) : result.fullStream;

    const pendingApprovals = await streamAdapter.consumePass(turnStream);
    if (pendingApprovals.length === 0 || signal?.aborted) {
      break;
    }

    for (const pendingApproval of pendingApprovals) {
      if (signal?.aborted) break;
      const toolDef = mcpHub.getTool(pendingApproval.toolName);
      const { approved } = await approvalGate.requireApproval({
        sessionId,
        engine: "mastra",
        toolName: pendingApproval.toolName,
        riskLevel: toolDef?.riskLevel ?? "high",
        summary: `Execute tool "${pendingApproval.toolName}" with args: ${JSON.stringify(pendingApproval.args).slice(0, 180)}`,
        payload: {
          args: pendingApproval.args,
          runId: pendingApproval.runId,
          toolCallId: pendingApproval.toolCallId,
        },
        scope: buildApprovalScope(pendingApproval.args),
        signal,
      });

      if (signal?.aborted) break;

      if (approved) {
        result = await agent.approveToolCall({
          ...baseStreamOptions,
          runId: pendingApproval.runId,
          toolCallId: pendingApproval.toolCallId,
        });
      } else {
        const reason = "Rejected by user approval gate";
        streamAdapter.recordApprovalDenied(pendingApproval as PendingToolApproval, reason);
        result = await agent.declineToolCall({
          ...baseStreamOptions,
          runId: pendingApproval.runId,
          toolCallId: pendingApproval.toolCallId,
          reason,
        });
      }
    }
    if (signal?.aborted) break;
  }

  return result;
}
