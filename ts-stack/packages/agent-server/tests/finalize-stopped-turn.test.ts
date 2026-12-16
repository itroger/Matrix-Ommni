import { describe, expect, test } from "bun:test";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { createStoppedTurnFinalizer } from "../src/turns/finalize-stopped-turn.ts";

function fakeSession(id: string): Session {
  return {
    id,
    mode: "chat",
    title: "Interrupted turn",
    workspacePath: null,
    mastraThreadId: null,
    opencodeSessionId: null,
    modelTier: "local",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

describe("createStoppedTurnFinalizer", () => {
  test("persists partial reasoning/text/tools and emits message.completed", async () => {
    const bus = new SSEEventBus();
    bus.emit("session-1", "message.started", {
      messageId: "message-1",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("session-1", "message.part.delta", {
      messageId: "message-1",
      partId: "part-1",
      kind: "reasoning",
      delta: "thinking…",
    });
    bus.emit("session-1", "message.part.delta", {
      messageId: "message-1",
      partId: "part-2",
      kind: "text",
      delta: "partial answer",
    });

    const appended: Array<Record<string, unknown>> = [];
    const store = {
      getSession: async (id: string) => fakeSession(id),
      appendMessage: async (input: Record<string, unknown>) => {
        appended.push(input);
        return input;
      },
    } as unknown as MatrixPostgresStore;

    let completed: Record<string, unknown> | null = null;
    bus.subscribe("session-1", (event) => {
      if (event.type === "message.completed") completed = event.payload;
    });

    const finalize = createStoppedTurnFinalizer({
      bus,
      store,
      discardPartialOnStop: new Set(),
    });
    await finalize("session-1");

    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      sessionId: "session-1",
      role: "assistant",
      mode: "chat",
      content: "partial answer",
    });
    const metadata = appended[0]!.metadata as Record<string, unknown>;
    expect(metadata.interrupted).toBe(true);
    expect(metadata.reasoning).toBeUndefined();
    expect(metadata.tools).toBeUndefined();
    const parts = metadata.parts as Array<Record<string, unknown>>;
    expect(parts.map((part) => part.kind)).toEqual(["reasoning", "text"]);
    expect(parts[0]?.text).toBe("thinking…");
    expect(completed).toMatchObject({
      messageId: "message-1",
      interrupted: true,
      content: "partial answer",
      reasoning: "thinking…",
      parts: [
        { kind: "reasoning", text: "thinking…" },
        { kind: "text", text: "partial answer" },
      ],
    });
    expect(bus.getActiveStream("session-1")).toBeNull();
  });

  test("delayed cleanup for turn A never clears turn B's live snapshot", async () => {
    const bus = new SSEEventBus();
    bus.emit("session-3", "message.started", {
      messageId: "message-A",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("session-3", "message.part.delta", {
      messageId: "message-A",
      partId: "part-a",
      kind: "text",
      delta: "old partial",
    });

    let releaseGetSession!: () => void;
    const getSessionGate = new Promise<void>((resolve) => {
      releaseGetSession = resolve;
    });
    const store = {
      getSession: async (id: string) => {
        await getSessionGate;
        return fakeSession(id);
      },
      appendMessage: async (input: Record<string, unknown>) => input,
    } as unknown as MatrixPostgresStore;

    const finalize = createStoppedTurnFinalizer({
      bus,
      store,
      discardPartialOnStop: new Set(),
    });
    // Simulate turn A's cleanup timing out while awaiting the database, then
    // a newer turn B starting and establishing its own live snapshot.
    const oldCleanup = finalize("session-3", "message-A");
    bus.emit("session-3", "message.started", {
      messageId: "message-B",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("session-3", "message.part.delta", {
      messageId: "message-B",
      partId: "part-b",
      kind: "text",
      delta: "new answer",
    });

    releaseGetSession();
    await oldCleanup;

    const snapshot = bus.getActiveStream("session-3");
    expect(snapshot).not.toBeNull();
    expect(snapshot?.messageId).toBe("message-B");
    expect(snapshot?.content).toBe("new answer");
  });

  test("mismatched messageId cleanup leaves the current turn snapshot untouched", async () => {
    const bus = new SSEEventBus();
    bus.emit("session-4", "message.started", {
      messageId: "message-B",
      engine: "mastra",
      modelId: "gemma-4",
    });
    let appendCalls = 0;
    const store = {
      getSession: async (id: string) => fakeSession(id),
      appendMessage: async () => {
        appendCalls += 1;
        return {};
      },
    } as unknown as MatrixPostgresStore;
    const finalize = createStoppedTurnFinalizer({
      bus,
      store,
      discardPartialOnStop: new Set(),
    });

    await finalize("session-4", "message-A");

    expect(appendCalls).toBe(0);
    expect(bus.getActiveStream("session-4")?.messageId).toBe("message-B");
  });

  test("discards partial output when delete/truncate owns the stop", async () => {
    const bus = new SSEEventBus();
    bus.emit("session-2", "message.started", {
      messageId: "message-2",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("session-2", "message.part.delta", {
      messageId: "message-2",
      partId: "part-1",
      kind: "text",
      delta: "will be discarded",
    });

    let appendCalls = 0;
    const store = {
      getSession: async (id: string) => fakeSession(id),
      appendMessage: async () => {
        appendCalls += 1;
        return {};
      },
    } as unknown as MatrixPostgresStore;

    const finalize = createStoppedTurnFinalizer({
      bus,
      store,
      discardPartialOnStop: new Set(["session-2"]),
    });
    await finalize("session-2");

    expect(appendCalls).toBe(0);
    expect(bus.getActiveStream("session-2")).toBeNull();
  });
});
