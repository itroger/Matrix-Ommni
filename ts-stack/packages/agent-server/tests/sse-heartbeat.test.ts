import { describe, expect, test } from "bun:test";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { createAgentServer } from "../src/app.ts";

const TEST_CONFIG = {
  OMNI_HOST: "127.0.0.1",
  OMNI_PORT: "3000",
  OMNI_AUTH_TOKEN: "test-token",
} as const;

function requestHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    host: "127.0.0.1",
    authorization: "Bearer test-token",
    ...extra,
  };
}

function frameData(frame: string): Record<string, unknown> | null {
  const dataLine = frame.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) return null;
  try {
    return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

describe("SSE heartbeat frames", () => {
  test("do not advertise an SSE id, keeping Last-Event-ID on replayable events", async () => {
    const runtime = createAgentServer(loadCoreConfig(TEST_CONFIG));

    try {
      const response = await runtime.app.request("http://127.0.0.1/api/mastra/matrix/events", {
        headers: requestHeaders(),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      expect(response.body).not.toBeNull();

      const reader = response.body!.getReader();
      const first = await reader.read();
      const frame = new TextDecoder().decode(first.value);

      expect(frame).toContain("event: heartbeat");
      // A heartbeat id would become the client's Last-Event-ID, but heartbeats
      // are never stored in the replay ring buffer.
      expect(frame).not.toMatch(/^id:/m);

      await reader.cancel();
    } finally {
      await runtime.mcpHub.closeAll();
      await runtime.store.close();
    }
  });

  test("replays events missed after a heartbeat when the client resumes from its id", async () => {
    const runtime = createAgentServer(loadCoreConfig(TEST_CONFIG));
    const sessionId = "sess-heartbeat-replay";

    try {
      // 1. Connect and read the initial heartbeat, capturing its payload id the
      //    way an older client would have treated it as Last-Event-ID.
      const firstStream = await runtime.app.request(
        `http://127.0.0.1/api/mastra/matrix/sessions/${sessionId}/events`,
        { headers: requestHeaders() },
      );
      const firstReader = firstStream.body!.getReader();
      const heartbeatFrame = new TextDecoder().decode((await firstReader.read()).value);
      const heartbeatId = String(frameData(heartbeatFrame)?.eventId ?? "");
      expect(heartbeatId).not.toBe("");
      await firstReader.cancel();

      // 2. Emit an event while the client is disconnected.
      const missed = runtime.bus.emit(sessionId, "message.started", {
        messageId: "msg-replayed",
        engine: "mastra",
        modelId: "gemma-4",
      });

      // 3. Resume from the heartbeat id: the bus must fall back to sequence
      //    replay because that id was never stored in history.
      const resumed = await runtime.app.request(
        `http://127.0.0.1/api/mastra/matrix/sessions/${sessionId}/events`,
        { headers: requestHeaders({ "Last-Event-ID": heartbeatId }) },
      );
      const resumedReader = resumed.body!.getReader();
      const replayedFrame = new TextDecoder().decode((await resumedReader.read()).value);

      expect(replayedFrame).toContain(`id: ${missed.eventId}`);
      expect(replayedFrame).toContain("event: message.started");
      expect(
        JSON.parse(
          replayedFrame
            .split("\n")
            .find((line) => line.startsWith("data:"))!
            .slice(5)
            .trim(),
        ),
      ).toMatchObject({ eventId: missed.eventId, sessionId });

      await resumedReader.cancel();
    } finally {
      await runtime.mcpHub.closeAll();
      await runtime.store.close();
    }
  });
});
