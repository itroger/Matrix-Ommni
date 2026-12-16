import type {
  AgentNetworkRunResult,
  AgentNetworkStreamEvent,
  OmniSSEEvent,
} from "@matrix-agent/shared-types";
import { OmniSSEEventSchema } from "@matrix-agent/shared-types";
import { MATRIX_API, MatrixClientError, type OmniHttpContext } from "./http.ts";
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

export async function streamNetworkTask(
  ctx: OmniHttpContext,
  input: { task: string; modelTier?: string },
  onEvent?: (event: AgentNetworkStreamEvent) => void,
  signal?: AbortSignal,
): Promise<AgentNetworkRunResult> {
  const res = await ctx.fetchImpl(`${ctx.baseUrl}${MATRIX_API}/network/stream`, {
    method: "POST",
    headers: ctx.headers({ Accept: "text/event-stream" }),
    body: JSON.stringify(input),
    signal,
  });
  if (!res.ok) {
    throw new MatrixClientError("streamNetworkTask", res.status, await res.text().catch(() => ""));
  }
  if (!res.body) {
    throw new Error("streamNetworkTask received empty response body");
  }

  let finalResult: AgentNetworkRunResult | null = null;
  let streamError: string | null = null;

  await consumeEventStream(res.body, {
    onEvent: (frame) => {
      try {
        const event = JSON.parse(frame.data) as AgentNetworkStreamEvent;
        onEvent?.(event);
        if (event.type === "network-result" && event.result) {
          finalResult = event.result;
        } else if (event.type === "network-error") {
          streamError = event.error ?? "Agent network stream failed";
        }
      } catch {
        // Ignore malformed SSE frame
      }
    },
  });

  if (streamError) {
    throw new Error(streamError);
  }
  if (!finalResult) {
    throw new Error("streamNetworkTask ended without receiving network-result");
  }
  return finalResult;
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
