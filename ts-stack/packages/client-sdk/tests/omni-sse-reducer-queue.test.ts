import { describe, expect, test } from "bun:test";
import type { OmniSSEEvent } from "@matrix-agent/shared-types";
import type { OmniReduceContext, OmniStreamState } from "../src/omni-sse-reducer.ts";
import { reduceOmniEvent } from "../src/omni-sse-reducer.ts";
import {
  countPersistedMessageRows,
  interruptTranscript,
  queuedTurnsToTranscriptEntries,
  type TranscriptEntry,
} from "../src/omni-transcript.ts";

function state(overrides: Partial<OmniStreamState> = {}): OmniStreamState {
  return {
    transcript: [],
    sessionDiffs: [],
    pendingApprovals: [],
    pendingForms: [],
    isRunning: false,
    pendingTurns: 0,
    liveTps: 0,
    sessions: [],
    activeSession: null,
    mode: "chat",
    ...overrides,
  };
}

function ctx(overrides: Partial<OmniReduceContext> = {}): OmniReduceContext {
  return {
    currentSessionId: "sess-1",
    mode: "chat",
    metrics: { startMs: 0, chars: 0 },
    snapshotCutoff: new Map(),
    ...overrides,
  };
}

function event(
  type: OmniSSEEvent["type"],
  payload: Record<string, unknown>,
  sessionId = "sess-1",
): OmniSSEEvent {
  return {
    eventId: `1-${Math.floor(Math.random() * 1e9)}`,
    sessionId,
    timestamp: new Date().toISOString(),
    type,
    payload,
  } as OmniSSEEvent;
}

function userEntry(overrides: Partial<TranscriptEntry> = {}): TranscriptEntry {
  return {
    id: "user-x",
    role: "user",
    mode: "chat",
    content: "hi",
    parts: [],
    diffs: [],
    streaming: false,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("turn queue lifecycle reduction", () => {
  test("local stop marks a textless reply interrupted before SSE completion", () => {
    const user = userEntry();
    const reply = userEntry({
      id: "reply",
      role: "assistant",
      content: "",
      streaming: true,
      parts: [{ kind: "reasoning", partId: "r1", text: "thinking" }],
    });
    const queued = userEntry({ id: "queued", pending: true });
    expect(interruptTranscript([user, reply, queued], 123)).toEqual([
      user,
      { ...reply, streaming: false, interrupted: true, completedAtMs: 123 },
    ]);
  });

  test("message.completed keeps the session running while turns are queued", () => {
    const result = reduceOmniEvent(
      state({ pendingTurns: 1, isRunning: true }),
      event("message.completed", {
        messageId: "m-a",
        engine: "mastra",
        modelId: "model",
        parts: [{ kind: "text", partId: "m-a:0", text: "answer" }],
      }),
      ctx(),
    );
    expect(result.state.isRunning).toBe(true);
  });

  test("message.completed prefers canonical content without re-projecting parts", () => {
    const result = reduceOmniEvent(
      state({ pendingTurns: 0, isRunning: true }),
      event("message.completed", {
        messageId: "m-canonical",
        engine: "mastra",
        modelId: "model",
        content: "canonical text",
        parts: [{ kind: "text", partId: "m-canonical:0", text: "derived text" }],
      }),
      ctx(),
    );
    const entry = result.state.transcript?.find((item) => item.id === "m-canonical");
    expect(entry?.content).toBe("canonical text");
  });

  test("message.completed falls back to projecting parts for older servers", () => {
    const result = reduceOmniEvent(
      state({ pendingTurns: 0, isRunning: true }),
      event("message.completed", {
        messageId: "m-legacy",
        engine: "mastra",
        modelId: "model",
        parts: [{ kind: "text", partId: "m-legacy:0", text: "legacy derived text" }],
      }),
      ctx(),
    );
    const entry = result.state.transcript?.find((item) => item.id === "m-legacy");
    expect(entry?.content).toBe("legacy derived text");
  });

  test("message.completed clears the running state once the queue is drained", () => {
    const result = reduceOmniEvent(
      state({ pendingTurns: 0, isRunning: true }),
      event("message.completed", {
        messageId: "m-a",
        engine: "mastra",
        modelId: "model",
        parts: [{ kind: "text", partId: "m-a:0", text: "answer" }],
      }),
      ctx(),
    );
    expect(result.state.isRunning).toBe(false);
  });

  test("turn.queued records queue depth and appends a pending bubble for other clients", () => {
    const result = reduceOmniEvent(
      state(),
      event("turn.queued", {
        messageId: "m-b",
        content: "second question",
        platform: "web",
        position: 1,
      }),
      ctx(),
    );
    expect(result.state.pendingTurns).toBe(1);
    expect(result.state.isRunning).toBe(true);
    const appended = result.state.transcript?.at(-1);
    expect(appended).toMatchObject({
      id: "queued-m-b",
      role: "user",
      pending: true,
      turnMessageId: "m-b",
      content: "second question",
    });
  });

  test("turn.queued does not duplicate the sending client's optimistic bubble", () => {
    const result = reduceOmniEvent(
      state({
        transcript: [userEntry({ id: "user-1", turnMessageId: "m-b", pending: true })],
      }),
      event("turn.queued", {
        messageId: "m-b",
        content: "second question",
        platform: "web",
        position: 1,
      }),
      ctx(),
    );
    // No append happens: the reducer leaves the transcript untouched and only
    // reports the new queue depth.
    expect(result.state.transcript).toBeUndefined();
    expect(result.state.pendingTurns).toBe(1);
  });

  test("turn.started clears the bubble's pending flag and reports remaining depth", () => {
    const result = reduceOmniEvent(
      state({
        pendingTurns: 2,
        transcript: [userEntry({ id: "user-1", turnMessageId: "m-b", pending: true })],
      }),
      event("turn.started", { messageId: "m-b", remaining: 1 }),
      ctx(),
    );
    expect(result.state.pendingTurns).toBe(1);
    expect(result.state.isRunning).toBe(true);
    expect(result.state.transcript?.[0]?.pending).toBe(false);
  });

  test("message.started also reconciles the pending bubble of the executing turn", () => {
    const result = reduceOmniEvent(
      state({
        transcript: [userEntry({ id: "user-1", turnMessageId: "m-a", pending: true })],
      }),
      event("message.started", { messageId: "m-a", engine: "mastra", modelId: "model" }),
      ctx(),
    );
    expect(result.state.transcript?.[0]?.pending).toBe(false);
    // The assistant entry is still appended for the new turn.
    expect(result.state.transcript?.some((e) => e.id === "m-a")).toBe(true);
  });

  test("turn.queue.cleared removes the dropped turns' pending bubbles from the tail", () => {
    const result = reduceOmniEvent(
      state({
        pendingTurns: 2,
        transcript: [
          userEntry({ id: "user-0", turnMessageId: "m-a", pending: false }),
          userEntry({ id: "user-1", turnMessageId: "m-b", pending: true }),
          userEntry({ id: "user-2", turnMessageId: "m-c", pending: true }),
        ],
      }),
      event("turn.queue.cleared", { droppedCount: 2 }),
      ctx(),
    );
    expect(result.state.pendingTurns).toBe(0);
    expect(result.state.transcript).toHaveLength(1);
    expect(result.state.transcript?.[0]?.id).toBe("user-0");
  });

  test("conditional turn.queue.cleared removes only the targeted pending bubble", () => {
    const result = reduceOmniEvent(
      state({
        pendingTurns: 3,
        transcript: [
          userEntry({ id: "user-0", turnMessageId: "m-a", pending: false }),
          userEntry({ id: "user-1", turnMessageId: "m-b", pending: true }),
          userEntry({ id: "user-2", turnMessageId: "m-c", pending: true }),
          userEntry({ id: "user-3", turnMessageId: "m-d", pending: true }),
        ],
      }),
      event("turn.queue.cleared", {
        droppedCount: 1,
        messageId: "m-c",
        remaining: 2,
      }),
      ctx(),
    );
    expect(result.state.pendingTurns).toBe(2);
    expect(result.state.transcript?.map((entry) => entry.id)).toEqual([
      "user-0",
      "user-1",
      "user-3",
    ]);
  });

  test("turn.queue.cleared never touches the persisted active turn's message", () => {
    const result = reduceOmniEvent(
      state({
        transcript: [userEntry({ id: "user-0", pending: false })],
      }),
      event("turn.queue.cleared", { droppedCount: 3 }),
      ctx(),
    );
    expect(result.state.transcript).toHaveLength(1);
  });

  test("countPersistedMessageRows ignores optimistic pending bubbles", () => {
    expect(
      countPersistedMessageRows([
        userEntry({ id: "user-0", pending: false }),
        userEntry({ id: "user-1", pending: true }),
      ]),
    ).toBe(1);
  });

  test("queuedTurnsToTranscriptEntries rebuilds pending bubbles after a reconnect", () => {
    const entries = queuedTurnsToTranscriptEntries(
      [
        {
          messageId: "m-b",
          content: "queued question",
          enqueuedAt: "2026-12-07T00:00:00.000Z",
        },
      ],
      "code",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "queued-m-b",
      role: "user",
      mode: "code",
      content: "queued question",
      pending: true,
      turnMessageId: "m-b",
    });
  });
});
