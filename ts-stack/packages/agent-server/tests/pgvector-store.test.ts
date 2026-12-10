import { describe, expect, test } from "bun:test";
import type { Pool } from "pg";
import { PgVectorStore } from "@matrix-agent/core-infra";

interface QueryCall {
  text: string;
  params?: unknown[];
}

class FakePool {
  readonly calls: QueryCall[] = [];
  ended = false;

  constructor(
    private readonly responder: (
      text: string,
      params?: unknown[],
    ) => { rows?: unknown[]; rowCount?: number } | Promise<{ rows?: unknown[]; rowCount?: number }>,
  ) {}

  async query(text: string, params?: unknown[]) {
    this.calls.push({ text, params });
    return this.responder(text, params);
  }

  async end() {
    this.ended = true;
  }
}

function storeWith(pool: FakePool): PgVectorStore {
  return new PgVectorStore("postgres://unused", undefined, pool as unknown as Pool);
}

const NOW = "2026-01-02T03:04:05.000Z";

describe("PgVectorStore row mapping and SQL contract", () => {
  test("createSession maps the stored model tier without normalization", async () => {
    const sessionRow = {
      id: "session-1",
      mode: "code",
      title: "Fix tests",
      workspace_path: "/tmp/ws",
      mastra_thread_id: "mastra-1",
      opencode_session_id: "ses_1",
      model_tier: "cloud-reasoning",
      created_at: NOW,
      updated_at: NOW,
    };
    const pool = new FakePool(() => ({ rows: [sessionRow] }));
    const store = storeWith(pool);

    const session = await store.createSession({
      mode: "code",
      title: "Fix tests",
      workspacePath: "/tmp/ws",
      modelTier: "local",
    });

    expect(session).toEqual({
      id: "session-1",
      mode: "code",
      title: "Fix tests",
      workspacePath: "/tmp/ws",
      mastraThreadId: "mastra-1",
      opencodeSessionId: "ses_1",
      modelTier: "cloud-reasoning",
      createdAt: NOW,
      updatedAt: NOW,
    });

    expect(pool.calls).toHaveLength(1);
    const [sessionId, mode, title, workspacePath, threadId, opencodeId, modelTier] =
      pool.calls[0]!.params as unknown[];
    expect(typeof sessionId).toBe("string");
    expect(mode).toBe("code");
    expect(title).toBe("Fix tests");
    expect(workspacePath).toBe("/tmp/ws");
    expect(threadId).toBe(sessionId);
    expect(opencodeId).toBeNull();
    expect(modelTier).toBe("local");
  });

  test("appendMessage serializes metadata and returns the mapped message", async () => {
    const messageRow = {
      id: "message-1",
      session_id: "session-1",
      role: "assistant",
      mode: "chat",
      platform: "web",
      content: "hello",
      metadata: { engine: "mastra" },
      created_at: NOW,
    };
    const pool = new FakePool(() => ({ rows: [messageRow] }));
    const store = storeWith(pool);

    const message = await store.appendMessage({
      sessionId: "session-1",
      role: "assistant",
      mode: "chat",
      platform: "web",
      content: "hello",
      metadata: { engine: "mastra" },
    });

    expect(message).toEqual({
      id: "message-1",
      sessionId: "session-1",
      role: "assistant",
      mode: "chat",
      platform: "web",
      content: "hello",
      metadata: {
        engine: "mastra",
        parts: [{ kind: "text", partId: "message-1:content", text: "hello" }],
      },
      createdAt: NOW,
    });

    const insert = pool.calls[0]!;
    expect(insert.text).toContain("INSERT INTO messages");
    expect(insert.params).toEqual([
      "session-1",
      "assistant",
      "chat",
      "web",
      "hello",
      JSON.stringify({ engine: "mastra" }),
    ]);
    expect(pool.calls[1]!.text).toContain("UPDATE sessions");
  });

  test("listMessages projects legacy tools/reasoning rows into ordered parts", async () => {
    const row = {
      id: "legacy-1",
      session_id: "session-1",
      role: "assistant",
      mode: "code",
      platform: "cli",
      content: "final answer",
      metadata: {
        engine: "opencode",
        reasoning: "thinking",
        tools: [
          {
            callId: "call-1",
            engine: "opencode",
            toolName: "read",
            args: { path: "a.ts" },
            status: "success",
            startedAt: NOW,
          },
        ],
      },
      created_at: NOW,
    };
    const pool = new FakePool(() => ({ rows: [row] }));
    const store = storeWith(pool);

    const [message] = await store.listMessages("session-1", 10);
    expect(message?.metadata.reasoning).toBeUndefined();
    expect(message?.metadata.tools).toBeUndefined();
    expect(message?.metadata.parts).toEqual([
      { kind: "reasoning", partId: "legacy-1:reasoning", text: "thinking" },
      {
        kind: "tool",
        partId: "call-1",
        callId: "call-1",
        toolName: "read",
        args: { path: "a.ts" },
        status: "success",
        startedAt: NOW,
      },
      { kind: "text", partId: "legacy-1:content", text: "final answer" },
    ]);
  });

  test("healthCheck reports failures without throwing and close ends the pool", async () => {
    const failing = new FakePool(() => {
      throw new Error("db down");
    });
    await expect(storeWith(failing).healthCheck()).resolves.toEqual({
      ok: false,
      error: "db down",
    });

    const healthy = new FakePool(() => ({ rows: [{ "?column?": 1 }] }));
    await expect(storeWith(healthy).healthCheck()).resolves.toEqual({ ok: true });

    const pool = new FakePool(() => ({ rows: [] }));
    const closeStore = new PgVectorStore("postgres://unused", undefined, pool as unknown as Pool);
    await closeStore.close();
    expect(pool.ended).toBe(true);
  });
});
