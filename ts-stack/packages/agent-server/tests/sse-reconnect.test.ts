import { describe, expect, test } from "bun:test";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { OmniSSEEvent } from "@matrix-agent/shared-types";
import { createAgentServer } from "../src/app.ts";
import { SSEEventBus } from "../src/bus/sse-bus.ts";

describe("SSEEventBus reconnect, restart detection, replay expiry, and bounds", () => {
  test("detects server instance restart when Last-Event-ID has a different instanceId", () => {
    const oldBus = new SSEEventBus({ maxHistory: 50, instanceId: "boot0001" });
    const e1 = oldBus.emit("sess-1", "message.started", {
      messageId: "m-1",
      engine: "mastra",
    });

    const newBus = new SSEEventBus({ maxHistory: 50, instanceId: "boot0002" });
    newBus.emit("sess-1", "message.started", {
      messageId: "m-2",
      engine: "mastra",
    });

    const received: OmniSSEEvent[] = [];
    const sub = newBus.subscribeWithReplay("sess-1", (evt) => received.push(evt), e1.eventId);

    expect(sub.resyncRequired).toBe(true);
    expect(sub.resyncReason).toBe("server_restarted");
    expect(sub.replayedCount).toBe(0);
    expect(received.length).toBe(0);
    sub.unsubscribe();
  });

  test("signals replay_window_expired when Last-Event-ID was evicted from ring buffer", () => {
    const bus = new SSEEventBus({ maxHistory: 5, instanceId: "boot0001" });
    const first = bus.emit("sess-1", "message.started", {
      messageId: "m-1",
      engine: "mastra",
    });

    // Overflow the 5-event ring buffer
    for (let i = 0; i < 10; i += 1) {
      bus.emit("sess-1", "message.part.delta", {
        messageId: "m-1",
        partId: "m-1:0",
        kind: "text",
        delta: `tok-${i}`,
      });
    }

    const received: OmniSSEEvent[] = [];
    const sub = bus.subscribeWithReplay("sess-1", (evt) => received.push(evt), first.eventId);

    expect(sub.resyncRequired).toBe(true);
    expect(sub.resyncReason).toBe("replay_window_expired");
    sub.unsubscribe();
  });

  test("evicts dead subscribers that throw during emit and enforces maxSubscribers", () => {
    const bus = new SSEEventBus({ maxSubscribers: 3 });
    let aliveCount = 0;

    bus.subscribe("sess-1", () => {
      throw new Error("broken pipe");
    });
    const unsubAlive = bus.subscribe("sess-1", () => {
      aliveCount += 1;
    });

    expect(bus.activeConnectionCount()).toBe(2);
    bus.emit("sess-1", "message.started", { messageId: "m-1", engine: "mastra" });
    // Dead subscriber was evicted automatically
    expect(bus.activeConnectionCount()).toBe(1);
    expect(aliveCount).toBe(1);

    // Enforces maxSubscribers cap
    const u2 = bus.subscribe("sess-1", () => {});
    const u3 = bus.subscribe("sess-1", () => {});
    const u4 = bus.subscribe("sess-1", () => {});
    expect(bus.activeConnectionCount()).toBe(3);

    unsubAlive();
    u2();
    u3();
    u4();
    expect(bus.activeConnectionCount()).toBe(0);
  });

  test("bounds activeStreams count and prunes stale snapshots by TTL", () => {
    const bus = new SSEEventBus({ maxActiveStreams: 2, activeStreamTtlMs: 1_000 });
    bus.emit("s-1", "message.started", { messageId: "m-1", engine: "mastra" });
    bus.emit("s-2", "message.started", { messageId: "m-2", engine: "mastra" });
    bus.emit("s-3", "message.started", { messageId: "m-3", engine: "mastra" });

    // Triggering pruneStaleStreams enforces maxActiveStreams
    bus.pruneStaleStreams();
    const activeCount = ["s-1", "s-2", "s-3"].filter(
      (id) => bus.getActiveStream(id) !== null,
    ).length;
    expect(activeCount).toBe(2);

    // Future timestamp exceeds TTL -> all remaining snapshots pruned
    const removed = bus.pruneStaleStreams(Date.now() + 10_000);
    expect(removed).toBe(2);
    expect(bus.getActiveStream("s-2")).toBeNull();
    expect(bus.getActiveStream("s-3")).toBeNull();
  });

  test("HTTP SSE endpoint advertises X-Matrix-Server-Instance and resyncRequired on restart", async () => {
    const runtime = createAgentServer(
      loadCoreConfig({
        OMNI_HOST: "127.0.0.1",
        OMNI_PORT: "3000",
        OMNI_AUTH_TOKEN: "test-token",
      }),
    );

    try {
      const response = await runtime.app.request(
        "http://127.0.0.1/api/mastra/matrix/sessions/sess-r/events",
        {
          headers: {
            host: "127.0.0.1",
            authorization: "Bearer test-token",
            // Simulate Last-Event-ID from a previous server boot
            "Last-Event-ID": "oldboot9-1700000000000-42",
          },
        },
      );
      expect(response.status).toBe(200);
      const instanceHeader = response.headers.get("X-Matrix-Server-Instance");
      expect(instanceHeader).toBe(runtime.bus.getInstanceId());

      const reader = response.body!.getReader();
      const frame = new TextDecoder().decode((await reader.read()).value);
      const dataLine = frame.split("\n").find((l) => l.startsWith("data:"))!;
      const parsed = JSON.parse(dataLine.slice(5).trim()) as {
        type: string;
        payload: {
          serverInstanceId?: string;
          resyncRequired?: boolean;
          resyncReason?: string;
        };
      };

      expect(parsed.type).toBe("heartbeat");
      expect(parsed.payload.serverInstanceId).toBe(runtime.bus.getInstanceId());
      expect(parsed.payload.resyncRequired).toBe(true);
      expect(parsed.payload.resyncReason).toBe("server_restarted");

      await reader.cancel();
    } finally {
      await runtime.mcpHub.closeAll();
      await runtime.store.close();
    }
  });
});
