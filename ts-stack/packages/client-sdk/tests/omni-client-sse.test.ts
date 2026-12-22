import { describe, expect, test } from "bun:test";
import type { OmniSSEEvent } from "@matrix-agent/shared-types";
import { OmniClient } from "../src/index.ts";
import {
  type OmniReduceContext,
  type OmniStreamState,
  reduceOmniEvent,
} from "../src/omni-sse-reducer.ts";

function makeStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("OmniClient SSE framing & lifecycle", () => {
  test("parses CRLF frames and multi-line data fields per SSE spec", async () => {
    const payload: OmniSSEEvent = {
      eventId: "evt-1",
      sessionId: "sess-1",
      timestamp: "2026-12-09T00:00:00.000Z",
      type: "message.part.delta",
      payload: {
        messageId: "m-1",
        partId: "p-1",
        kind: "text",
        delta: "hello world",
      },
    };
    const prettyJson = JSON.stringify(payload, null, 2);
    // Split pretty-printed JSON across multiple `data:` lines with CRLF endings,
    // including a chunk boundary right in the middle of `\r\n`.
    const frame =
      `id: evt-1\r\n` +
      prettyJson
        .split("\n")
        .map((line) => `data: ${line}`)
        .join("\r\n") +
      `\r\n\r\n`;

    const splitAt = frame.indexOf("\r\n") + 1; // right between \r and \n
    const chunks = [frame.slice(0, splitAt), frame.slice(splitAt)];

    let calls = 0;
    const received: OmniSSEEvent[] = [];
    let unsub: (() => void) | undefined;

    await new Promise<void>((resolve, reject) => {
      const client = new OmniClient({
        baseUrl: "http://localhost:8080",
        reconnectBaseDelayMs: 5000,
        fetch: async () => {
          calls += 1;
          return makeStreamResponse(chunks);
        },
      });

      unsub = client.subscribeEvents("sess-1", {
        onEvent(evt) {
          received.push(evt);
          unsub?.();
          resolve();
        },
        onError(err) {
          unsub?.();
          reject(err);
        },
      });
    });

    expect(calls).toBe(1);
    expect(received).toHaveLength(1);
    expect(received[0]?.type).toBe("message.part.delta");
    if (received[0]?.type === "message.part.delta") {
      expect(received[0].payload.delta).toBe("hello world");
    }
  });

  test("cancels pending reconnect timer on unsubscribe", async () => {
    let calls = 0;
    const client = new OmniClient({
      baseUrl: "http://localhost:8080",
      reconnectBaseDelayMs: 40,
      fetch: async () => {
        calls += 1;
        return new Response("down", { status: 503 });
      },
    });

    let errorSeen = false;
    const unsub = client.subscribeEvents(null, {
      onEvent() {},
      onError() {
        errorSeen = true;
      },
    });

    // Wait for initial failed fetch and reconnect timer to be scheduled
    await new Promise((r) => setTimeout(r, 15));
    expect(errorSeen).toBe(true);
    expect(calls).toBe(1);

    // Unsubscribe before the 40ms reconnect timer fires
    unsub();
    await new Promise((r) => setTimeout(r, 80));
    expect(calls).toBe(1);
  });

  test("URL-encodes sessionId and approvalId in path parameters", async () => {
    const seenUrls: string[] = [];
    const client = new OmniClient({
      baseUrl: "http://localhost:8080",
      fetch: async (input) => {
        seenUrls.push(String(input));
        return new Response(JSON.stringify({ aborted: true, approval: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });

    await client.abortSession("sess/with space?x=1");
    await client.submitApprovalDecision("appr/1#2", { decision: "approve_once", platform: "web" });

    expect(seenUrls[0]).toBe(
      "http://localhost:8080/api/mastra/matrix/sessions/sess%2Fwith%20space%3Fx%3D1/abort",
    );
    expect(seenUrls[1]).toBe(
      "http://localhost:8080/api/mastra/matrix/approvals/appr%2F1%232/decision",
    );
  });
});

describe("mode.switched SSE replay deduplication", () => {
  test("does not duplicate system transcript entry when mode.switched replays", () => {
    const baseState: OmniStreamState = {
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
    };
    const ctx: OmniReduceContext = {
      currentSessionId: "sess-1",
      mode: "chat",
      metrics: { startMs: 0, chars: 0 },
      snapshotCutoff: new Map(),
    };
    const evt: OmniSSEEvent = {
      eventId: "mode-42",
      sessionId: "sess-1",
      timestamp: "2026-12-09T00:00:00.000Z",
      type: "mode.switched",
      payload: { from: "chat", to: "code", bridgedMemoryCount: 3 },
    };

    const first = reduceOmniEvent(baseState, evt, ctx);
    expect(first.state.transcript).toHaveLength(1);
    expect(first.effects).toHaveLength(1);

    const nextState: OmniStreamState = {
      ...baseState,
      ...first.state,
    };
    const replay = reduceOmniEvent(nextState, evt, ctx);
    expect(replay.state.transcript).toBeUndefined();
    expect(replay.effects).toHaveLength(0);
    expect(replay.state.mode).toBe("code");
  });
});

describe("OmniClient.streamNetworkTask native Mastra network stream", () => {
  test("consumes @mastra/client-js native network chunks and aggregates the result", async () => {
    const encoder = new TextEncoder();
    const frames = [
      {
        type: "routing-agent-start",
        runId: "network-run-1",
        payload: {
          agentId: "matrix-network-supervisor",
          networkId: "matrix-collaborative-network",
          runId: "network-run-1",
          inputData: {
            task: "test",
            primitiveId: "",
            primitiveType: "none",
            iteration: -1,
            isOneOff: false,
            verboseIntrospection: true,
          },
        },
      },
      {
        type: "agent-execution-start",
        runId: "network-run-1",
        payload: {
          agentId: "research-agent",
          args: {
            task: "lookup",
            prompt: "lookup",
            primitiveId: "researchAgent",
            primitiveType: "agent",
            result: "",
            selectionReason: "need facts",
            iteration: 0,
          },
          runId: "step-1",
        },
      },
      {
        type: "agent-execution-event-text-delta",
        runId: "network-run-1",
        payload: {
          type: "text-delta",
          payload: { text: "facts" },
          runId: "step-1",
        },
      },
      {
        type: "agent-execution-end",
        runId: "network-run-1",
        payload: {
          agentId: "research-agent",
          task: "lookup",
          result: "facts",
          isComplete: false,
          iteration: 0,
          usage: {},
          runId: "step-1",
        },
      },
      {
        type: "routing-agent-text-delta",
        runId: "network-run-1",
        payload: { text: "协作完成" },
      },
      {
        type: "routing-agent-text-delta",
        runId: "network-run-1",
        payload: { text: "结果" },
      },
      {
        type: "network-execution-event-finish",
        runId: "network-run-1",
        payload: { result: "协作完成结果", completionReason: "Task complete", iteration: 1 },
      },
    ];
    const chunked = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");

    const seenUrls: string[] = [];
    let seenBody: Record<string, unknown> | undefined;
    const client = new OmniClient({
      baseUrl: "http://localhost:8080",
      fetch: async (input, init) => {
        seenUrls.push(String(input));
        if (init?.body) seenBody = JSON.parse(String(init.body)) as Record<string, unknown>;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode(chunked));
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });

    const seenTypes: string[] = [];
    const result = await client.streamNetworkTask(
      { task: "test", modelTier: "cloud-fast" },
      (chunk) => seenTypes.push(chunk.type),
    );

    expect(seenUrls[0]).toBe("http://localhost:8080/api/mastra/agents/networkSupervisor/network");
    expect(seenBody?.messages).toBe("test");
    expect(seenBody?.requestContext).toEqual({ modelTier: "cloud-fast" });
    expect(seenTypes).toEqual([
      "routing-agent-start",
      "agent-execution-start",
      "agent-execution-event-text-delta",
      "agent-execution-end",
      "routing-agent-text-delta",
      "routing-agent-text-delta",
      "network-execution-event-finish",
    ]);
    expect(result.finalAnswer).toBe("协作完成结果");
    expect(result.delegatedAgents).toEqual(["research-agent"]);
    expect(result.interactionHistory["research-agent"]?.[0]?.output).toBe("facts");
    expect(result.traceId).toBe("network-run-1");
  });
});
