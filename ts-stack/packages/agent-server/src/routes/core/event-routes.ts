import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { SSEEventBus } from "../../bus/sse-bus.ts";

export interface EventRoutesDeps {
  bus: SSEEventBus;
}

/** Global & per-session SSE event streams with heartbeats and replay. */
export function registerEventRoutes(app: Hono, basePath: string, deps: EventRoutesDeps): void {
  const { bus } = deps;

  const handleSSE = (c: Context, sessionId: string | null) => {
    const lastEventId = c.req.header("Last-Event-ID") ?? null;
    c.header("X-Matrix-Server-Instance", bus.getInstanceId());

    return streamSSE(c, async (stream) => {
      let cleanedUp = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let resolveStream: (() => void) | undefined;
      let unsubscribe: (() => void) | undefined;

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe?.();
        resolveStream?.();
      };

      const closed = new Promise<void>((resolve) => {
        resolveStream = resolve;
      });

      stream.onAbort(cleanup);

      const subscription = bus.subscribeWithReplay(
        sessionId,
        (event) => {
          if (cleanedUp) return;
          void stream
            .writeSSE({
              id: event.eventId,
              event: event.type,
              data: JSON.stringify(event),
            })
            .catch(cleanup);
        },
        lastEventId,
      );
      unsubscribe = subscription.unsubscribe;

      const sendHeartbeat = (initial = false) => {
        const eventId = bus.nextEventId();
        const payload: {
          activeConnections: number;
          serverInstanceId: string;
          resyncRequired?: boolean;
          resyncReason?: "server_restarted" | "replay_window_expired";
        } = {
          activeConnections: bus.activeConnectionCount(),
          serverInstanceId: bus.getInstanceId(),
        };
        if (initial && subscription.resyncRequired) {
          payload.resyncRequired = true;
          if (subscription.resyncReason) {
            payload.resyncReason = subscription.resyncReason;
          }
        }
        return stream.writeSSE({
          // Never advertise a heartbeat as the SSE `id`. Heartbeats are not
          // stored in the replay ring buffer, so a client resuming with that
          // id would fail the exact-id lookup and replay nothing.
          event: "heartbeat",
          data: JSON.stringify({
            eventId,
            sessionId: sessionId ?? "global",
            timestamp: new Date().toISOString(),
            type: "heartbeat",
            payload,
          }),
        });
      };

      // Flush the initial SSE frame immediately so HTTP clients resolve headers
      // without waiting for the first heartbeat interval.
      try {
        await sendHeartbeat(true);
      } catch {
        cleanup();
        return;
      }

      if (cleanedUp) return;

      heartbeatTimer = setInterval(() => {
        if (cleanedUp) return;
        void sendHeartbeat(false).catch(cleanup);
      }, 20_000);

      // Keep the stream open until the client disconnects.
      await closed;
    });
  };

  app.get(`${basePath}/events`, (c) => handleSSE(c, null));
  app.get(`${basePath}/sessions/:id/events`, (c) => handleSSE(c, c.req.param("id")));
}
