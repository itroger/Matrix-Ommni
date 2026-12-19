import { describe, expect, test } from "bun:test";
import type { OmniSSEEvent } from "@matrix-agent/shared-types";
import {
  type OmniReduceContext,
  type OmniStreamState,
  reduceOmniEvent,
} from "../src/omni-sse-reducer.ts";
import { activeStreamToTranscriptEntry } from "../src/omni-transcript.ts";

function baseState(overrides: Partial<OmniStreamState> = {}): OmniStreamState {
  return {
    transcript: [],
    sessionDiffs: [],
    pendingApprovals: [],
    pendingForms: [],
    isRunning: true,
    pendingTurns: 0,
    liveTps: 0,
    sessions: [],
    activeSession: null,
    mode: "chat",
    ...overrides,
  };
}

function baseCtx(): OmniReduceContext {
  return {
    currentSessionId: "sess-1",
    mode: "chat",
    metrics: { startMs: 0, chars: 0 },
    snapshotCutoff: new Map(),
  };
}

function statusEvent(
  phase: "thinking" | "answering" | "tool_running",
  timestamp: string,
  extra: Record<string, unknown> = {},
): OmniSSEEvent {
  return {
    eventId: `evt-${timestamp}`,
    sessionId: "sess-1",
    timestamp,
    type: "message.status",
    payload: {
      messageId: "m-1",
      phase,
      startedAt: timestamp,
      ...extra,
    },
  };
}

describe("message.status reduction", () => {
  test("tracks thinking -> tool_running -> thinking phases on the active entry", () => {
    let state = baseState();
    let result = reduceOmniEvent(
      state,
      {
        eventId: "evt-start",
        sessionId: "sess-1",
        timestamp: "2026-12-20T00:00:00.000Z",
        type: "message.started",
        payload: { messageId: "m-1", engine: "mastra", modelId: "model" },
      },
      baseCtx(),
    );
    state = { ...state, ...result.state };

    result = reduceOmniEvent(
      state,
      statusEvent("tool_running", "2026-12-20T00:00:01.000Z", {
        toolCallId: "c-1",
        toolName: "network_collaborate",
      }),
      baseCtx(),
    );
    state = { ...state, ...result.state };
    expect(state.transcript[0]).toMatchObject({
      phase: "tool_running",
      phaseStartedAt: "2026-12-20T00:00:01.000Z",
      activeToolCallId: "c-1",
      activeToolName: "network_collaborate",
    });

    result = reduceOmniEvent(state, statusEvent("thinking", "2026-12-20T00:00:02.000Z"), baseCtx());
    state = { ...state, ...result.state };
    expect(state.transcript[0]).toMatchObject({
      phase: "thinking",
      phaseStartedAt: "2026-12-20T00:00:02.000Z",
    });
    expect(state.transcript[0]?.activeToolCallId).toBeUndefined();
    expect(state.transcript[0]?.activeToolName).toBeUndefined();
  });

  test("activeStream snapshot restore preserves phase and running tool identity", () => {
    const entry = activeStreamToTranscriptEntry({
      sessionId: "sess-1",
      messageId: "m-1",
      engine: "mastra",
      content: "",
      reasoning: "thinking",
      tools: [],
      parts: [{ kind: "reasoning", partId: "m-1:reasoning", text: "thinking" }],
      diffs: [],
      phase: "tool_running",
      phaseStartedAt: "2026-12-20T00:00:01.000Z",
      activeToolCallId: "c-1",
      activeToolName: "network_collaborate",
      startedAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:01.000Z",
    });
    expect(entry).toMatchObject({
      phase: "tool_running",
      phaseStartedAt: "2026-12-20T00:00:01.000Z",
      activeToolCallId: "c-1",
      activeToolName: "network_collaborate",
    });
  });
});

test("OpenCode and legacy streams infer answering and retain parallel tools", () => {
  const ctx = baseCtx();
  let state = baseState();
  const timestamp = "2026-12-20T00:00:00.000Z";
  const base = { timestamp, sessionId: "sess-1", eventId: "e" };
  const messageId = "m-1";
  function apply(event: OmniSSEEvent) {
    state = { ...state, ...reduceOmniEvent(state, event, ctx).state };
    return state.transcript[0];
  }
  apply({
    ...base,
    type: "message.started",
    payload: { messageId, engine: "opencode", modelId: "model" },
  });
  const delta = {
    ...base,
    type: "message.part.delta",
    payload: { messageId, partId: "t", kind: "text", delta: "answer" },
  } as const;
  expect(apply(delta)?.phase).toBe("answering");
  function tool(callId: string, status: "running" | "success") {
    return apply({
      ...base,
      type: "message.part.updated",
      payload: {
        messageId,
        part: {
          kind: "tool",
          callId,
          partId: callId,
          toolName: callId,
          args: {},
          status,
          startedAt: timestamp,
        },
      },
    });
  }
  tool("a", "running");
  tool("b", "running");
  expect(tool("a", "success")).toMatchObject({ phase: "tool_running", activeToolCallId: "b" });
  expect(tool("b", "success")?.phase).toBe("thinking");
  expect(apply(delta)?.phase).toBe("answering");
});
