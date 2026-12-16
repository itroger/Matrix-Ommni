import { describe, expect, test } from "bun:test";
import { OmniClient } from "../src/index.ts";

describe("OmniClient.sendMessage idempotent retry", () => {
  test("retries transient failures with the same clientRequestId and Idempotency-Key", async () => {
    const seen: Array<{ body: Record<string, unknown>; key: string | null }> = [];
    const client = new OmniClient({
      baseUrl: "http://localhost:3000",
      sendRetryBaseDelayMs: 0,
      fetch: async (_input, init) => {
        const headers = new Headers(init?.headers);
        seen.push({
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
          key: headers.get("Idempotency-Key"),
        });
        if (seen.length === 1) return new Response("unavailable", { status: 503 });
        return new Response(
          JSON.stringify({ accepted: true, messageId: "m-1" }),
          { status: 202, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const result = await client.sendMessage("sess-1", {
      content: "hello",
      platform: "web",
    });
    expect(result).toEqual({ accepted: true, messageId: "m-1" });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.body.clientRequestId).toBeString();
    expect(seen[1]!.body.clientRequestId).toBe(seen[0]!.body.clientRequestId);
    expect(seen[1]!.key).toBe(seen[0]!.key);
    expect(seen[1]!.key).toBe(seen[0]!.body.clientRequestId);
  });

  test("does not retry non-retryable 4xx responses", async () => {
    let calls = 0;
    const client = new OmniClient({
      baseUrl: "http://localhost:3000",
      sendRetryBaseDelayMs: 0,
      fetch: async () => {
        calls += 1;
        return new Response("bad request", { status: 400 });
      },
    });
    await expect(
      client.sendMessage("sess-1", { content: "hello", platform: "web" }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});
