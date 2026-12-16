import type { MastraClient } from "@mastra/client-js";
import type {
  AgentNetworkRunResult,
  OmniSSEEvent,
} from "@matrix-agent/shared-types";
import { OmniSSEEventSchema } from "@matrix-agent/shared-types";
import { MATRIX_API, type OmniHttpContext } from "./http.ts";
import { MastraRequestContext } from "./mastra-client.ts";
import { consumeEventStream } from "./sse.ts";

export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "closed";

export interface SubscribeEventsHandlers {
  onEvent: (event: OmniSSEEvent) => void;
  onStateChange?: (state: ConnectionState) => void;
  onError?: (error: Error) => void;
  /**
   * Fired when the server signals that the replay window expired or the
   * server process restarted, so the caller should re-fetch session state
   * from `GET /sessions/:id`.
   */
  onResyncRequired?: (reason: "server_restarted" | "replay_window_expired") => void;
}

type NetworkStreamResponse = Awaited<
  ReturnType<ReturnType<MastraClient["getAgent"]>["network"]>
>;

/** Native Mastra network stream chunk emitted by `agent.network()`. */
export type MastraNetworkChunk = Parameters<
  Parameters<NetworkStreamResponse["processDataStream"]>[0]["onChunk"]
>[0];

export interface AgentNetworkStreamResult {
  networkName: string;
  traceId: string;
  modelId: string;
  durationMs: number;
  finalAnswer: string;
  delegatedAgents: string[];
  interactionHistory: Record<
    string,
    Array<{ input: string; output: string; timestamp: string }>
  >;
  interactionSummary: string;
  evaluation?: AgentNetworkRunResult["evaluation"];
}

const NETWORK_AGENT_ID = "networkSupervisor";
const NETWORK_NAME = "matrix-collaborative-network";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function serializePayload(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value ?? "");
  }
}

function getNestedAgentChunk(
  chunk: MastraNetworkChunk,
): { type: string; payload: Record<string, unknown> } | null {
  const outer = chunk as unknown as {
    type?: string;
    payload?: unknown;
  };
  if (!outer.type?.startsWith("agent-execution-event-")) return null;
  const inner = asRecord(outer.payload);
  if (!inner) return null;
  const innerType =
    typeof inner.type === "string"
      ? inner.type
      : outer.type.slice("agent-execution-event-".length);
  const payload = asRecord(inner.payload) ?? inner;
  return { type: innerType, payload };
}

function abortError(): Error {
  return typeof DOMException !== "undefined"
    ? new DOMException("Aborted", "AbortError")
    : Object.assign(new Error("Aborted"), { name: "AbortError" });
}

/**
 * Runs an Agent Network task through the official `@mastra/client-js`
 * `agent.network()` stream (`POST /api/mastra/agents/networkSupervisor/network`)
 * and aggregates native `NetworkChunkType` frames into a UI-friendly result.
 */
export async function streamNetworkTask(
  mastraClient: MastraClient,
  input: { task: string; modelTier?: string },
  onChunk?: (chunk: MastraNetworkChunk) => void,
  signal?: AbortSignal,
): Promise<AgentNetworkStreamResult> {
  if (signal?.aborted) throw abortError();

  const startedAt = Date.now();
  const agent = mastraClient.getAgent(NETWORK_AGENT_ID);
  const requestContext = new MastraRequestContext<{ modelTier?: string }>();
  if (input.modelTier) requestContext.set("modelTier", input.modelTier);
  const response = await agent.network(input.task, {
    maxSteps: 12,
    ...(input.modelTier ? { requestContext } : {}),
  });

  const interactionHistory: AgentNetworkStreamResult["interactionHistory"] = {};
  const runningAgents = new Map<string, { agentId: string; input: string }>();
  const agentByStep = new Map<string, string>();
  let routingText = "";
  let finishResult = "";
  let traceId = "";
  let streamError: string | null = null;

  const onAbort = () => {
    void response.body?.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await response.processDataStream({
      onChunk: (chunk: MastraNetworkChunk) => {
        onChunk?.(chunk);
        const outer = chunk as unknown as {
          type: string;
          runId?: string;
          payload?: Record<string, unknown>;
        };
        if (!traceId && typeof outer.runId === "string") {
          traceId = outer.runId;
        }
        const payload = asRecord(outer.payload) ?? {};

        if (outer.type === "routing-agent-text-delta") {
          if (typeof payload.text === "string") routingText += payload.text;
        } else if (outer.type === "agent-execution-start") {
          const agentId =
            typeof payload.agentId === "string" ? payload.agentId : "unknown-agent";
          const stepId = typeof payload.runId === "string" ? payload.runId : "";
          const args = asRecord(payload.args);
          const key = stepId || `${agentId}-${Date.now()}`;
          const inputPayload = serializePayload(
            args?.prompt ?? args?.task ?? args ?? {},
          );
          runningAgents.set(key, { agentId, input: inputPayload });
          if (stepId) agentByStep.set(stepId, key);
        } else if (outer.type === "agent-execution-end") {
          const stepId = typeof payload.runId === "string" ? payload.runId : "";
          const key = stepId ? (agentByStep.get(stepId) ?? stepId) : "";
          const tracked = key ? runningAgents.get(key) : undefined;
          const agentId =
            (typeof payload.agentId === "string" ? payload.agentId : undefined) ??
            tracked?.agentId ??
            "unknown-agent";
          const output = serializePayload(payload.result ?? "");
          const entries = interactionHistory[agentId] ?? [];
          entries.push({
            input: tracked?.input ?? "{}",
            output,
            timestamp: new Date().toISOString(),
          });
          interactionHistory[agentId] = entries;
          if (key) runningAgents.delete(key);
        } else if (outer.type === "network-execution-event-finish") {
          if (typeof payload.result === "string") finishResult = payload.result;
        } else if (outer.type === "error") {
          const err = asRecord(payload.error);
          streamError =
            (typeof err?.message === "string" ? err.message : undefined) ??
            (typeof payload.error === "string" ? payload.error : "Agent network stream failed");
        } else {
          const nested = getNestedAgentChunk(chunk);
          if (nested?.type === "error") {
            const err = asRecord(nested.payload.error);
            streamError =
              (typeof err?.message === "string" ? err.message : undefined) ??
              "Agent network stream failed";
          }
        }
      },
    });
  } catch (err) {
    if (signal?.aborted) throw abortError();
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
  if (signal?.aborted) throw abortError();
  if (streamError) throw new Error(streamError);

  const finalAnswer = (routingText || finishResult).trim();
  const delegatedAgents = Object.keys(interactionHistory).filter(
    (agentId) => (interactionHistory[agentId]?.length ?? 0) > 0,
  );
  const interactionSummary =
    Object.entries(interactionHistory)
      .map(([agentId, entries]) => `${agentId}: ${entries.map((e) => e.output).join(" | ")}`)
      .join("\n") || "(no specialist delegation occurred)";

  return {
    networkName: NETWORK_NAME,
    traceId,
    modelId: "",
    durationMs: Date.now() - startedAt,
    finalAnswer: finalAnswer || "(Agent Network returned empty output)",
    delegatedAgents,
    interactionHistory,
    interactionSummary,
  };
}

/**
 * Subscribes to the unified Matrix SSE stream with exponential backoff reconnect,
 * `Last-Event-ID` replay, server-restart detection, and bounded event deduplication.
 */
export function subscribeEvents(
  ctx: OmniHttpContext,
  reconnectOptions: {
    reconnectBaseDelayMs: number;
    maxReconnectDelayMs: number;
  },
  sessionId: string | null,
  handlers: SubscribeEventsHandlers,
): () => void {
  let closed = false;
  let attempt = 0;
  let lastEventId: string | null = null;
  let lastServerInstanceId: string | null = null;
  const seenEventIds: string[] = [];
  const seenEventIdSet = new Set<string>();
  const MAX_SEEN_EVENT_IDS = 512;
  let controller: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const recordSeenEventId = (id: string): boolean => {
    if (seenEventIdSet.has(id)) return false;
    seenEventIdSet.add(id);
    seenEventIds.push(id);
    if (seenEventIds.length > MAX_SEEN_EVENT_IDS) {
      const evicted = seenEventIds.shift();
      if (evicted) seenEventIdSet.delete(evicted);
    }
    return true;
  };

  const setState = (state: ConnectionState) => handlers.onStateChange?.(state);

  const connect = async () => {
    if (closed) return;
    reconnectTimer = null;
    setState(attempt === 0 ? "connecting" : "reconnecting");
    controller = new AbortController();

    const endpoint = sessionId
      ? `${ctx.baseUrl}${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/events`
      : `${ctx.baseUrl}${MATRIX_API}/events`;

    const headers: Record<string, string> = {
      Accept: "text/event-stream",
    };
    if (ctx.authToken) headers.Authorization = `Bearer ${ctx.authToken}`;
    if (lastEventId) headers["Last-Event-ID"] = lastEventId;

    try {
      const res = await ctx.fetchImpl(endpoint, { headers, signal: controller.signal });
      if (!res.ok || !res.body) {
        throw new Error(`SSE stream failed with HTTP ${res.status}`);
      }

      const headerInstanceId = res.headers.get("X-Matrix-Server-Instance");
      if (headerInstanceId && lastServerInstanceId && headerInstanceId !== lastServerInstanceId) {
        lastEventId = null;
        seenEventIds.length = 0;
        seenEventIdSet.clear();
        handlers.onResyncRequired?.("server_restarted");
      }
      if (headerInstanceId) {
        lastServerInstanceId = headerInstanceId;
      }

      attempt = 0;
      setState("connected");

      await consumeEventStream(res.body, {
        onId: (id) => {
          lastEventId = id;
        },
        onEvent: (frame) => {
          try {
            const parsed = OmniSSEEventSchema.parse(JSON.parse(frame.data));
            if (parsed.type === "heartbeat") {
              const payload = parsed.payload;
              if (payload.serverInstanceId) {
                if (lastServerInstanceId && payload.serverInstanceId !== lastServerInstanceId) {
                  lastEventId = null;
                  seenEventIds.length = 0;
                  seenEventIdSet.clear();
                  handlers.onResyncRequired?.("server_restarted");
                }
                lastServerInstanceId = payload.serverInstanceId;
              }
              if (payload.resyncRequired) {
                handlers.onResyncRequired?.(payload.resyncReason ?? "replay_window_expired");
              }
              handlers.onEvent(parsed);
              return;
            }
            if (!recordSeenEventId(parsed.eventId)) {
              return;
            }
            handlers.onEvent(parsed);
          } catch (err) {
            handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
          }
        },
        onError: (err) => handlers.onError?.(err),
      });
    } catch (err) {
      if (!closed) {
        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    }

    if (!closed) {
      attempt += 1;
      const delay = Math.min(
        reconnectOptions.reconnectBaseDelayMs * 2 ** (attempt - 1),
        reconnectOptions.maxReconnectDelayMs,
      );
      reconnectTimer = setTimeout(connect, delay);
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    controller?.abort();
    setState("closed");
  };
}
