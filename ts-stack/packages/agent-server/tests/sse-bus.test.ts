import { describe, expect, test } from "bun:test";
import type { OmniSSEEvent } from "@matrix-agent/shared-types";
import { SSEEventBus } from "../src/bus/sse-bus.ts";

describe("SSEEventBus & ActiveStreamSnapshot", () => {
  test("fans out per-session and global events accurately and replays via Last-Event-ID", () => {
    const bus = new SSEEventBus(50);
    const sessionAEvents: OmniSSEEvent[] = [];
    const globalEvents: OmniSSEEvent[] = [];

    const unsubA = bus.subscribe("sess-a", (evt) => sessionAEvents.push(evt));
    const unsubGlobal = bus.subscribe(null, (evt) => globalEvents.push(evt));

    const e1 = bus.emit("sess-a", "message.started", {
      messageId: "msg-1",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("sess-b", "message.started", {
      messageId: "msg-2",
      engine: "opencode",
      modelId: "deepseek",
    });
    bus.emit("sess-a", "message.delta", {
      messageId: "msg-1",
      delta: "Hello ",
    });

    expect(sessionAEvents.length).toBe(2);
    expect(globalEvents.length).toBe(3);

    // Replay missed events for sess-a after e1
    const replayed: OmniSSEEvent[] = [];
    const unsubReplay = bus.subscribe("sess-a", (evt) => replayed.push(evt), e1.eventId);
    expect(replayed.length).toBe(1);
    expect(replayed[0]?.type).toBe("message.delta");

    unsubA();
    unsubGlobal();
    unsubReplay();
    expect(bus.activeConnectionCount()).toBe(0);
  });

  test("accumulates content, reasoning, tools, and diffs into ActiveStreamSnapshot and clears on completion", () => {
    const bus = new SSEEventBus();
    const sid = "sess-stream-1";

    bus.emit(sid, "message.started", {
      messageId: "m-100",
      engine: "opencode",
      modelId: "deepseek/deepseek-v4.1-flash-1017",
    });
    bus.emit(sid, "message.delta", {
      messageId: "m-100",
      delta: "Step 1: ",
      reasoningDelta: "Analyzing repo...",
    });
    bus.emit(sid, "tool.call", {
      callId: "c-1",
      engine: "opencode",
      toolName: "read_file",
      args: { path: "README.md" },
    });
    bus.emit(sid, "tool.result", {
      callId: "c-1",
      engine: "opencode",
      toolName: "read_file",
      ok: true,
      result: { bytes: 1024 },
    });
    bus.emit(sid, "code.diff", {
      filePath: "src/app.ts",
      language: "typescript",
      original: "const a = 1;",
      modified: "const a = 2;",
      unifiedDiff: "-const a = 1;\n+const a = 2;",
    });
    bus.emit(sid, "message.delta", {
      messageId: "m-100",
      delta: "Done.",
    });

    const snap = bus.getActiveStream(sid);
    expect(snap).not.toBeNull();
    expect(snap?.messageId).toBe("m-100");
    expect(snap?.content).toBe("Step 1: Done.");
    expect(snap?.reasoning).toBe("Analyzing repo...");
    expect(snap?.tools.length).toBe(1);
    expect(snap?.tools[0]?.status).toBe("success");
    expect(snap?.diffs.length).toBe(1);
    expect(snap?.diffs[0]?.filePath).toBe("src/app.ts");

    bus.emit(sid, "message.completed", {
      messageId: "m-100",
      content: "Step 1: Done.",
      engine: "opencode",
    });

    expect(bus.getActiveStream(sid)).toBeNull();
  });

  test("clearActiveStream drops aborted in-flight snapshot immediately", () => {
    const bus = new SSEEventBus();
    bus.emit("sess-abort", "message.started", {
      messageId: "m-abort",
      engine: "mastra",
    });
    expect(bus.getActiveStream("sess-abort")).not.toBeNull();
    bus.clearActiveStream("sess-abort");
    expect(bus.getActiveStream("sess-abort")).toBeNull();
  });

  test("replays newer events when Last-Event-ID is a heartbeat id absent from history", () => {
    const bus = new SSEEventBus(50);
    // Heartbeats call nextEventId() but are written straight to the stream, so
    // their ids never enter the replay ring buffer.
    const heartbeatId = bus.nextEventId();
    bus.emit("sess-heartbeat", "message.started", {
      messageId: "m-hb",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("sess-heartbeat", "message.delta", {
      messageId: "m-hb",
      delta: "hello",
    });

    const replayed: string[] = [];
    const unsubscribe = bus.subscribe(
      "sess-heartbeat",
      (event) => replayed.push(event.type),
      heartbeatId,
    );

    expect(replayed).toEqual(["message.started", "message.delta"]);
    unsubscribe();
  });

  test("sequence replay still filters by session", () => {
    const bus = new SSEEventBus(50);
    const heartbeatId = bus.nextEventId();
    bus.emit("sess-a", "message.started", {
      messageId: "m-a",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("sess-b", "message.started", {
      messageId: "m-b",
      engine: "mastra",
      modelId: "gemma-4",
    });

    const replayed: string[] = [];
    const unsubscribe = bus.subscribe("sess-a", (event) => replayed.push(event.sessionId), heartbeatId);
    expect(replayed).toEqual(["sess-a"]);
    unsubscribe();
  });
});
