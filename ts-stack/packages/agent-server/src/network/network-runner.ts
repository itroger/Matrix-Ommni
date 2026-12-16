import type { Agent } from "@mastra/core/agent";
import { trace } from "@opentelemetry/api";

function serializePayload(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value ?? "");
  }
}

export function resolveNetworkTraceId(): string {
  const activeSpan = trace.getActiveSpan();
  const otelTraceId = activeSpan?.spanContext()?.traceId;
  if (otelTraceId && !/^0+$/.test(otelTraceId)) {
    return otelTraceId;
  }
  return crypto.randomUUID().replace(/-/g, "");
}

export function summarizeInteractionHistory(
  interactionHistory: Record<string, Array<{ input: string; output: string; timestamp: string }>>,
): { delegatedAgents: string[]; interactionSummary: string } {
  const interactionSummary =
    Object.entries(interactionHistory)
      .map(([agent, entries]) => `${agent}: ${entries.map((e) => e.output).join(" | ")}`)
      .join("\n") || "(no specialist delegation occurred)";
  const delegatedAgents = Object.keys(interactionHistory).filter(
    (k) => (interactionHistory[k]?.length ?? 0) > 0,
  );
  return { delegatedAgents, interactionSummary };
}

/** Streams one native `Agent.network()` turn and collects delegation history + final text. */
export async function streamNetworkTask(args: {
  supervisor: Agent<any, any, any, any>;
  task: string;
  requestContext: unknown;
}): Promise<{
  finalAnswer: string;
  interactionHistory: Record<string, Array<{ input: string; output: string; timestamp: string }>>;
}> {
  const callArgs = new Map<string, unknown>();
  const callAgents = new Map<string, string>();
  const interactionHistory: Record<
    string,
    Array<{ input: string; output: string; timestamp: string }>
  > = {};
  let fullText = "";
  let streamError: unknown = null;

  const streamResult = await args.supervisor.stream(args.task, {
    maxSteps: 12,
    requestContext: args.requestContext as never,
  });

  for await (const part of streamResult.fullStream) {
    if (part.type === "tool-call") {
      const { toolName, toolCallId, args: toolArgs } = part.payload;
      if (toolName?.startsWith("agent-")) {
        callArgs.set(toolCallId, toolArgs);
        callAgents.set(toolCallId, toolName.slice("agent-".length));
      }
    } else if (part.type === "tool-result") {
      const { toolName, toolCallId, result } = part.payload;
      if (toolName?.startsWith("agent-")) {
        const agentKey = callAgents.get(toolCallId) ?? toolName.slice("agent-".length);
        const entries = interactionHistory[agentKey] ?? [];
        entries.push({
          input: serializePayload(callArgs.get(toolCallId)),
          output: serializePayload(result),
          timestamp: new Date().toISOString(),
        });
        interactionHistory[agentKey] = entries;
      }
    } else if (part.type === "text-delta") {
      const delta = part.payload.text;
      if (delta) fullText += delta;
    } else if (part.type === "error") {
      streamError = part.payload.error;
      break;
    }
  }

  if (streamError) {
    throw streamError instanceof Error ? streamError : new Error(String(streamError));
  }

  if (!fullText.trim()) {
    const resolvedText = await streamResult.text.catch(() => "");
    if (resolvedText?.trim()) fullText = resolvedText;
  }

  return {
    finalAnswer: fullText.trim() || "(Agent Network returned empty output)",
    interactionHistory,
  };
}
