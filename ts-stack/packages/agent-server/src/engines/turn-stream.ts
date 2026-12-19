import { type ChunkType, smoothStream } from "@mastra/core/stream";
import type { AskUserAnswer } from "@mastra/core/tools";
import type { ApprovalGate } from "../approval/gate.ts";
import type { QuestionGate } from "../forms/question-gate.ts";
import { buildApprovalScope } from "../mastra/adapters/message-adapter.ts";
import type {
  MastraTurnStreamAdapter,
  PendingToolPause,
} from "../mastra/adapters/stream-adapter.ts";
import type { MatrixMCPHub } from "../mastra/mcp/mastra-mcp.ts";
import {
  buildQuestionFormFields,
  QUESTION_DISMISSED_ANSWER,
} from "../mastra/tools/question-tool.ts";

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
  resumeStream(
    data: AskUserAnswer,
    options: { runId: string; toolCallId: string },
  ): Promise<ManagedTurnStreamResult>;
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

// Guard against a tool that resumes into the same suspension forever while
// allowing a turn to ask/approve across any number of distinct tool calls.
const MAX_RESUMES_PER_TOOL_CALL = 10;

/**
 * Consume native Mastra suspensions in order, routing questions to Matrix
 * forms and approvals to the permission gate.
 */
export async function consumeStreamWithApprovals(args: {
  agent: ManagedTurnAgent;
  initialResult: ManagedTurnStreamResult;
  baseStreamOptions: Record<string, unknown>;
  streamAdapter: Pick<
    MastraTurnStreamAdapter,
    "consumePass" | "recordApprovalDenied" | "recordQuestionReply"
  >;
  questionGate: QuestionGate;
  approvalGate: Pick<ApprovalGate, "requireApproval">;
  mcpHub: Pick<MatrixMCPHub, "getTool">;
  sessionId: string;
  signal?: AbortSignal;
  smoothing?: StreamSmoothingOptions;
}): Promise<ManagedTurnStreamResult> {
  const { agent, baseStreamOptions, streamAdapter, approvalGate, mcpHub, sessionId, signal } = args;
  let result = args.initialResult;

  // Drain each resumed stream before answering another parallel tool call.
  const waiting = new Map<string, PendingToolPause>();
  const resumed = new Set<string>();
  const resumeCounts = new Map<string, number>();
  while (true) {
    const turnStream = args.smoothing ? withSmoothing(result, args.smoothing) : result.fullStream;
    for (const item of await streamAdapter.consumePass(turnStream)) {
      if (!resumed.has(item.toolCallId)) waiting.set(item.toolCallId, item);
    }
    const pause = waiting.values().next().value;
    if (!pause || signal?.aborted) break;
    const { runId, toolCallId } = pause;
    const resumeCount = (resumeCounts.get(toolCallId) ?? 0) + 1;
    if (resumeCount > MAX_RESUMES_PER_TOOL_CALL) {
      throw new Error(`Too many tool suspensions for ${toolCallId}`);
    }
    resumeCounts.set(toolCallId, resumeCount);
    waiting.delete(toolCallId);
    resumed.add(toolCallId);
    if ("question" in pause) {
      // Native ask_user suspends once per question; answer each suspension
      // directly with the answer shape native resumeSchema expects.
      const answer = await args.questionGate.ask({
        sessionId,
        title: "Questions",
        fields: buildQuestionFormFields([pause.question]),
        signal,
      });
      if (signal?.aborted) break;
      const raw = answer.answered ? answer.answer.q0 : QUESTION_DISMISSED_ANSWER;
      if (typeof raw !== "string" && !Array.isArray(raw)) {
        throw new Error("Invalid question answer");
      }
      const reply: AskUserAnswer = raw;
      streamAdapter.recordQuestionReply(toolCallId, reply);
      result = await agent.resumeStream(reply, {
        ...baseStreamOptions,
        runId,
        toolCallId,
      });
      continue;
    }
    const toolDef = mcpHub.getTool(pause.toolName);
    const { approved } = await approvalGate.requireApproval({
      sessionId,
      engine: "mastra",
      toolName: pause.toolName,
      riskLevel: toolDef?.riskLevel ?? "high",
      summary: `Execute tool "${pause.toolName}" with args: ${JSON.stringify(pause.args).slice(0, 180)}`,
      payload: {
        args: pause.args,
        runId: pause.runId,
        toolCallId: pause.toolCallId,
      },
      scope: buildApprovalScope(pause.args),
      signal,
    });

    if (signal?.aborted) break;

    if (approved) {
      result = await agent.approveToolCall({
        ...baseStreamOptions,
        runId: pause.runId,
        toolCallId: pause.toolCallId,
      });
    } else {
      const reason = "Rejected by user approval gate";
      streamAdapter.recordApprovalDenied(pause, reason);
      result = await agent.declineToolCall({
        ...baseStreamOptions,
        runId: pause.runId,
        toolCallId: pause.toolCallId,
        reason,
      });
    }
  }

  return result;
}
