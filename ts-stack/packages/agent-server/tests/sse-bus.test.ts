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
    bus.emit("sess-a", "message.part.started", {
      messageId: "msg-1",
      part: { kind: "text", partId: "msg-1:0", text: "" },
    });
    bus.emit("sess-a", "message.part.delta", {
      messageId: "msg-1",
      partId: "msg-1:0",
      kind: "text",
      delta: "Hello ",
    });

    expect(sessionAEvents.length).toBe(3);
    expect(globalEvents.length).toBe(4);

    // Replay missed events for sess-a after e1
    const replayed: OmniSSEEvent[] = [];
    const unsubReplay = bus.subscribe("sess-a", (evt) => replayed.push(evt), e1.eventId);
    expect(replayed.length).toBe(2);
    expect(replayed[1]?.type).toBe("message.part.delta");

    unsubA();
    unsubGlobal();
    unsubReplay();
    expect(bus.activeConnectionCount()).toBe(0);
  });

  test("derives content, reasoning, tools, and diffs from live parts and clears on completion", () => {
    const bus = new SSEEventBus();
    const sid = "sess-stream-1";

    bus.emit(sid, "message.started", {
      messageId: "m-100",
      engine: "opencode",
      modelId: "deepseek-chat",
    });
    bus.emit(sid, "message.part.started", {
      messageId: "m-100",
      part: { kind: "text", partId: "m-100:0", text: "" },
    });
    bus.emit(sid, "message.part.delta", {
      messageId: "m-100",
      partId: "m-100:0",
      kind: "text",
      delta: "Step 1: ",
    });
    bus.emit(sid, "message.part.started", {
      messageId: "m-100",
      part: { kind: "reasoning", partId: "m-100:1", text: "" },
    });
    bus.emit(sid, "message.part.delta", {
      messageId: "m-100",
      partId: "m-100:1",
      kind: "reasoning",
      delta: "Analyzing repo...",
    });
    bus.emit(sid, "message.part.started", {
      messageId: "m-100",
      part: {
        kind: "tool",
        partId: "c-1",
        callId: "c-1",
        toolName: "read_file",
        args: { path: "README.md" },
        status: "running",
        startedAt: "2026-12-04T00:00:00.000Z",
      },
    });
    bus.emit(sid, "message.part.updated", {
      messageId: "m-100",
      part: {
        kind: "tool",
        partId: "c-1",
        callId: "c-1",
        toolName: "read_file",
        args: { path: "README.md" },
        status: "success",
        result: { bytes: 1024 },
        startedAt: "2026-12-04T00:00:00.000Z",
        completedAt: "2026-12-04T00:00:01.000Z",
      },
    });
    bus.emit(sid, "code.diff", {
      messageId: "m-100",
      filePath: "src/app.ts",
      language: "typescript",
      originalContent: "const a = 1;",
      modifiedContent: "const a = 2;",
      unifiedDiff: "-const a = 1;\n+const a = 2;",
    });
    bus.emit(sid, "message.part.delta", {
      messageId: "m-100",
      partId: "m-100:0",
      kind: "text",
      delta: "Done.",
    });

    const snap = bus.getActiveStream(sid);
    expect(snap).not.toBeNull();
    expect(snap?.messageId).toBe("m-100");
    expect(snap?.content).toBe("Step 1: Done.");
    expect(snap?.reasoning).toBe("Analyzing repo...");
    expect(snap?.tools.length).toBe(1);
    expect(snap?.tools[0]?.status).toBe("success");
    expect(snap?.parts.length).toBe(3);
    expect(snap?.diffs.length).toBe(1);
    expect(snap?.diffs[0]?.filePath).toBe("src/app.ts");

    bus.emit(sid, "message.completed", {
      messageId: "m-100",
      engine: "opencode",
      modelId: "deepseek-chat",
    });

    expect(bus.getActiveStream(sid)).toBeNull();
  });

  test("message.status updates activeStream phase, tool identity, and freshness", () => {
    const bus = new SSEEventBus();
    const sid = "sess-status-bus";
    bus.emit(sid, "message.started", { messageId: "m-1", engine: "mastra" });
    expect(bus.getActiveStream(sid)?.phase).toBe("thinking");

    const status = bus.emit(sid, "message.status", {
      messageId: "m-1",
      phase: "tool_running",
      startedAt: "2026-12-20T00:00:01.000Z",
      toolCallId: "c-1",
      toolName: "network_collaborate",
    });
    let snap = bus.getActiveStream(sid);
    expect(snap?.phase).toBe("tool_running");
    expect(snap?.phaseStartedAt).toBe("2026-12-20T00:00:01.000Z");
    expect(snap?.activeToolCallId).toBe("c-1");
    expect(snap?.activeToolName).toBe("network_collaborate");
    expect(snap?.updatedAt).toBe(status.timestamp);

    bus.emit(sid, "message.status", {
      messageId: "m-1",
      phase: "thinking",
      startedAt: "2026-12-20T00:00:02.000Z",
    });
    snap = bus.getActiveStream(sid);
    expect(snap?.phase).toBe("thinking");
    expect(snap?.phaseStartedAt).toBe("2026-12-20T00:00:02.000Z");
    expect(snap?.activeToolCallId).toBeUndefined();
    expect(snap?.activeToolName).toBeUndefined();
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

  test("clearActiveStream with messageId never deletes a newer turn's snapshot", () => {
    const bus = new SSEEventBus();
    bus.emit("sess-guard", "message.started", {
      messageId: "m-new",
      engine: "mastra",
    });
    bus.clearActiveStream("sess-guard", "m-old");
    expect(bus.getActiveStream("sess-guard")?.messageId).toBe("m-new");
    bus.clearActiveStream("sess-guard", "m-new");
    expect(bus.getActiveStream("sess-guard")).toBeNull();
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
    bus.emit("sess-heartbeat", "message.part.started", {
      messageId: "m-hb",
      part: { kind: "text", partId: "m-hb:0", text: "" },
    });
    bus.emit("sess-heartbeat", "message.part.delta", {
      messageId: "m-hb",
      partId: "m-hb:0",
      kind: "text",
      delta: "hello",
    });

    const replayed: string[] = [];
    const unsubscribe = bus.subscribe(
      "sess-heartbeat",
      (event) => replayed.push(event.type),
      heartbeatId,
    );

    expect(replayed).toEqual(["message.started", "message.part.started", "message.part.delta"]);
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
    const unsubscribe = bus.subscribe(
      "sess-a",
      (event) => replayed.push(event.sessionId),
      heartbeatId,
    );
    expect(replayed).toEqual(["sess-a"]);
    unsubscribe();
  });

  test("ignores late events from a superseded turn (abort grace expired)", () => {
    const bus = new SSEEventBus();
    const sid = "sess-race";

    // Old turn starts streaming, then a stop races it: the queue abandons the
    // wait after abortGraceMs and a new turn starts on the same session.
    bus.emit(sid, "message.started", {
      messageId: "m-old",
      engine: "opencode",
      modelId: "deepseek-chat",
    });
    bus.emit(sid, "message.part.started", {
      messageId: "m-old",
      part: { kind: "text", partId: "m-old:0", text: "" },
    });
    bus.emit(sid, "message.part.delta", {
      messageId: "m-old",
      partId: "m-old:0",
      kind: "text",
      delta: "stale ",
    });

    bus.emit(sid, "message.started", {
      messageId: "m-new",
      engine: "opencode",
      modelId: "deepseek-chat",
    });
    bus.emit(sid, "message.part.started", {
      messageId: "m-new",
      part: { kind: "text", partId: "m-new:0", text: "" },
    });
    bus.emit(sid, "message.part.delta", {
      messageId: "m-new",
      partId: "m-new:0",
      kind: "text",
      delta: "fresh",
    });

    // Old turn's late events arrive after the new turn began: they must not
    // pollute parts, diffs, or the live snapshot...
    bus.emit(sid, "message.part.delta", {
      messageId: "m-old",
      partId: "m-old:0",
      kind: "text",
      delta: "stale tokens",
    });
    bus.emit(sid, "code.diff", {
      messageId: "m-old",
      filePath: "src/stale.ts",
      language: "typescript",
      originalContent: "",
      modifiedContent: "",
      unifiedDiff: "",
    });

    const snap = bus.getActiveStream(sid);
    expect(snap?.messageId).toBe("m-new");
    expect(snap?.content).toBe("fresh");
    expect(snap?.diffs.length).toBe(0);

    // ...and a late completed from the old turn must not clear the new turn.
    bus.emit(sid, "message.completed", {
      messageId: "m-old",
      engine: "opencode",
      modelId: "deepseek-chat",
    });
    expect(bus.getActiveStream(sid)?.messageId).toBe("m-new");

    // The new turn's own completed still clears normally.
    bus.emit(sid, "message.completed", {
      messageId: "m-new",
      engine: "opencode",
      modelId: "deepseek-chat",
    });
    expect(bus.getActiveStream(sid)).toBeNull();
  });
});

test("OpenCode snapshot keeps answering through final reasoning updates", () => {
  const bus = new SSEEventBus(50);
  const messageId = "m";
  bus.emit("s", "message.started", { messageId, engine: "opencode", modelId: "model" });
  bus.emit("s", "message.part.delta", { messageId, partId: "t", kind: "text", delta: "answer" });
  expect(bus.getActiveStream("s")?.phase).toBe("answering");
  bus.emit("s", "message.part.updated", {
    messageId,
    part: { partId: "r", kind: "reasoning", text: "earlier" },
  });
  expect(bus.getActiveStream("s")?.phase).toBe("answering");
});
