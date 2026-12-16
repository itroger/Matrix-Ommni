import { describe, expect, test } from "bun:test";
import { OmniClient } from "../src/index.ts";

function recordingClient() {
  const requests: Array<{ url: string; body: string | undefined }> = [];
  const client = new OmniClient({
    baseUrl: "http://localhost:3000",
    fetch: async (input, init) => {
      requests.push({ url: String(input), body: init?.body as string | undefined });
      return new Response(JSON.stringify({ aborted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return { client, requests };
}

describe("OmniClient.abortSession conditional target validation", () => {
  test("rejects invalid specified messageIds without sending any request", async () => {
    const { client, requests } = recordingClient();
    const invalidTargets: unknown[] = ["", "   ", "\n\t", null, 42, true, {}];
    for (const messageId of invalidTargets) {
      await expect(
        client.abortSession(
          "sess-1",
          undefined,
          { messageId } as unknown as { messageId?: string },
        ),
      ).rejects.toThrow("messageId");
    }
    expect(requests).toEqual([]);
  });

  test("trims a valid target into a conditional body and omits the body when unspecified", async () => {
    const { client, requests } = recordingClient();
    await client.abortSession("sess-1", undefined, { messageId: " m-1 " });
    await client.abortSession("sess-1");
    await client.abortSession("sess-1", undefined, {});
    expect(requests).toHaveLength(3);
    expect(JSON.parse(requests[0]!.body!)).toEqual({ messageId: "m-1" });
    expect(requests[1]!.body).toBeUndefined();
    expect(requests[2]!.body).toBeUndefined();
  });
});
