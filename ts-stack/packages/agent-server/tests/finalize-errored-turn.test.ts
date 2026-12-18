import { describe, expect, test } from "bun:test";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { finalizeErroredTurn } from "../src/turns/finalize-errored-turn.ts";
import { TurnNotDispatchedError } from "../src/turns/intent.ts";

function fakeSession(id: string): Session {
  return {
    id,
    mode: "chat",
    title: "Errored turn",
    workspacePath: null,
    mastraThreadId: null,
    opencodeSessionId: null,
    modelTier: "local",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

describe("finalizeErroredTurn", () => {
  test("persists a failed turn (running image tool coerced to error) so a session switch shows an error card", async () => {
    const bus = new SSEEventBus();
    bus.emit("session-err", "message.started", {
      messageId: "message-err",
      engine: "mastra",
      modelId: "gemma-4",
    });
    bus.emit("session-err", "message.part.started", {
      messageId: "message-err",
      part: {
        kind: "tool",
        partId: "call-1",
        callId: "call-1",
        toolName: "image.generate",
        args: { prompt: "cyberpunk cityscape", width: 1920, height: 1080 },
        status: "running",
        startedAt: new Date(0).toISOString(),
      },
    });

    const appended: Array<Record<string, unknown>> = [];
    const store = {
      getSession: async (id: string) => fakeSession(id),
      appendMessage: async (input: Record<string, unknown>) => {
        appended.push(input);
        return input;
      },
    } as unknown as MatrixPostgresStore;

    // The caller (app.ts onTurnError) snapshots BEFORE emitting the SSE
    // `error` event — mirror that ordering here.
    await finalizeErroredTurn({ bus, store }, "session-err", new Error("boom"));
    bus.emit("session-err", "error", {
      code: "ENGINE_EXECUTION_ERROR",
      message: "boom",
      recoverable: true,
    });

    expect(appended).toHaveLength(1);
    expect(appended[0]).toMatchObject({
      sessionId: "session-err",
      role: "assistant",
      mode: "chat",
      content: "",
    });
    const metadata = appended[0]!.metadata as Record<string, unknown>;
    expect(metadata.interrupted).toBe(false);
    expect(metadata.error).toMatchObject({
      type: "ENGINE_EXECUTION_ERROR",
      message: "boom",
    });
    const parts = metadata.parts as Array<Record<string, unknown>>;
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      kind: "tool",
      toolName: "image.generate",
      status: "error",
      result: "生成失败，未收到工具结果",
    });
    expect(bus.getActiveStream("session-err")).toBeNull();
  });

  test("persists an error row even when the turn produced no partial output", async () => {
    const bus = new SSEEventBus();
    bus.emit("session-empty", "message.started", {
      messageId: "message-empty",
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

    await finalizeErroredTurn({ bus, store }, "session-empty", new Error("model channel down"));

    expect(appendCalls).toBe(1);
  });

  test("records an offline delegation error without adding a memory position", async () => {
    const bus = new SSEEventBus();
    bus.emit("offline", "message.started", {
      messageId: "offline-turn",
      engine: "mastra",
      mode: "code",
      modelId: "local",
    });
    const appended: unknown[] = [];
    const store = {
      getSession: async () => fakeSession("offline"),
      appendMessage: async (message: unknown) => appended.push(message),
    } as unknown as MatrixPostgresStore;
    await finalizeErroredTurn({ bus, store }, "offline", new TurnNotDispatchedError("offline"));
    expect(appended[0]).toMatchObject({
      mode: "code",
      metadata: { turnId: "offline-turn", memoryExcluded: true, error: { message: "offline" } },
    });
  });

  test("no-ops when there is no live snapshot (turn already settled)", async () => {
    const bus = new SSEEventBus();
    let appendCalls = 0;
    const store = {
      getSession: async (id: string) => fakeSession(id),
      appendMessage: async () => {
        appendCalls += 1;
        return {};
      },
    } as unknown as MatrixPostgresStore;

    await finalizeErroredTurn({ bus, store }, "session-none", new Error("late error"));

    expect(appendCalls).toBe(0);
  });
});
