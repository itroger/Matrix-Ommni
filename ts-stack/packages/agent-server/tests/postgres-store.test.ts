import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { MATRIX_MIGRATIONS_FOLDER, MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Pool } from "pg";

interface QueryCall {
  text: string;
  values?: unknown[];
  rowMode?: string;
}

type QueryInput = string | { text: string; values?: unknown[]; rowMode?: string };

class FakePool {
  readonly calls: QueryCall[] = [];
  ended = false;

  constructor(
    private readonly responder: (
      call: QueryCall,
    ) => { rows?: unknown[]; rowCount?: number } | Promise<{ rows?: unknown[]; rowCount?: number }>,
  ) {}

  async query(queryOrConfig: QueryInput, values?: unknown[]) {
    const call: QueryCall =
      typeof queryOrConfig === "string"
        ? { text: queryOrConfig, values }
        : {
            text: queryOrConfig.text,
            values: queryOrConfig.values ?? values,
            rowMode: queryOrConfig.rowMode,
          };
    this.calls.push(call);
    return this.responder(call);
  }

  async end() {
    this.ended = true;
  }
}

function storeWith(pool: FakePool): MatrixPostgresStore {
  return new MatrixPostgresStore("postgres://unused", undefined, pool as unknown as Pool);
}

const NOW = "2026-01-02T03:04:05.000Z";

describe("MatrixPostgresStore (Drizzle ORM) row mapping and SQL contract", () => {
  test("createSession maps the stored model tier without normalization", async () => {
    // Column order matches `sessions` schema definition in core-infra/src/db/schema.ts.
    const sessionRow = [
      "session-1",
      "code",
      "Fix tests",
      "/tmp/ws",
      "mastra-1",
      "ses_1",
      "cloud-fast",
      NOW,
      NOW,
    ];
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
      modelTier: "cloud-fast",
      createdAt: NOW,
      updatedAt: NOW,
    });

    expect(pool.calls).toHaveLength(1);
    const call = pool.calls[0]!;
    expect(call.text).toContain('insert into "sessions"');
    const [sessionId, mode, title, workspacePath, threadId, opencodeId, modelTier] =
      call.values as unknown[];
    expect(typeof sessionId).toBe("string");
    expect(mode).toBe("code");
    expect(title).toBe("Fix tests");
    expect(workspacePath).toBe("/tmp/ws");
    expect(threadId).toBe(sessionId);
    expect(opencodeId).toBeNull();
    expect(modelTier).toBe("local");
  });

  test("appendMessage serializes metadata and returns the mapped message", async () => {
    // Column order matches `messages` schema definition in core-infra/src/db/schema.ts.
    const messageRow = [
      "message-1",
      "session-1",
      "assistant",
      "chat",
      "web",
      "hello",
      { engine: "mastra" },
      NOW,
    ];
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
      metadata: { engine: "mastra" },
      createdAt: NOW,
    });

    const insert = pool.calls[0]!;
    expect(insert.text).toContain('insert into "messages"');
    expect(insert.values).toEqual([
      "session-1",
      "assistant",
      "chat",
      "web",
      "hello",
      JSON.stringify({ engine: "mastra" }),
    ]);
    expect(pool.calls[1]!.text).toContain('update "sessions"');
  });

  test("listMessages returns stored parts without legacy projection", async () => {
    const row = [
      "legacy-1",
      "session-1",
      "assistant",
      "code",
      "cli",
      "final answer",
      {
        engine: "opencode",
        reasoning: "thinking",
        tools: [{ callId: "call-1" }],
        parts: [{ kind: "text", partId: "legacy-1:content", text: "final answer" }],
      },
      NOW,
    ];
    const pool = new FakePool(() => ({ rows: [row] }));
    const store = storeWith(pool);

    const [message] = await store.listMessages("session-1", 10);
    expect(message?.metadata.parts).toEqual([
      { kind: "text", partId: "legacy-1:content", text: "final answer" },
    ]);
    expect(pool.calls[0]!.text).toContain('from "messages"');
  });

  test("updateMessageMetadata can refresh createdAt when a queued turn starts", async () => {
    const row = [
      "message-1",
      "session-1",
      "user",
      "chat",
      "web",
      "queued prompt",
      { turnState: "running", startedAt: NOW },
      NOW,
    ];
    const pool = new FakePool(() => ({ rows: [row] }));
    const store = storeWith(pool);

    const updated = await store.updateMessageMetadata(
      "message-1",
      { turnState: "running" },
      { touchCreatedAt: true },
    );
    expect(updated?.metadata.turnState).toBe("running");

    const call = pool.calls[0]!;
    expect(call.text).toContain('update "messages"');
    expect(call.text).toContain('"created_at" = NOW()');
    expect(call.text).toContain('"metadata" ||');
  });

  test("approvalRequests create and resolve use Drizzle query builder", async () => {
    const approvalRow = [
      "approval-1",
      "session-1",
      "mastra",
      "shell",
      "high",
      "rm -rf /tmp/scratch",
      { command: "rm -rf /tmp/scratch" },
      "pending",
      null,
      null,
      null,
      NOW,
      null,
    ];
    const resolvedRow = [
      "approval-1",
      "session-1",
      "mastra",
      "shell",
      "high",
      "rm -rf /tmp/scratch",
      { command: "rm -rf /tmp/scratch" },
      "approved",
      "web",
      "looks safe",
      null,
      NOW,
      NOW,
    ];
    let idx = 0;
    const pool = new FakePool(() => ({ rows: [idx++ === 0 ? approvalRow : resolvedRow] }));
    const store = storeWith(pool);

    const created = await store.createApprovalRequest({
      sessionId: "session-1",
      engine: "mastra",
      toolName: "shell",
      riskLevel: "high",
      summary: "rm -rf /tmp/scratch",
      payload: { command: "rm -rf /tmp/scratch" },
    });
    expect(created.status).toBe("pending");
    expect(pool.calls[0]!.text).toContain('insert into "approval_requests"');

    const resolved = await store.resolveApprovalRequest({
      id: "approval-1",
      status: "approved",
      decidedByPlatform: "web",
      reason: "looks safe",
    });
    expect(resolved?.status).toBe("approved");
    expect(resolved?.decidedByPlatform).toBe("web");
    expect(pool.calls[1]!.text).toContain('update "approval_requests"');
  });

  test("upsertPushDevice preserves liveActivityToken when omitted and updates when provided", async () => {
    const deviceRow = ["ios", "deadbeef", "live-1", NOW];
    const pool = new FakePool(() => ({ rows: [deviceRow] }));
    const store = storeWith(pool);

    const device = await store.upsertPushDevice({
      platform: "ios",
      deviceToken: "deadbeef",
    });
    expect(device).toEqual({
      platform: "ios",
      deviceToken: "deadbeef",
      liveActivityToken: "live-1",
      updatedAt: NOW,
    });
    const upsertWithoutLive = pool.calls[0]!;
    expect(upsertWithoutLive.text).toContain('insert into "push_devices"');
    expect(upsertWithoutLive.text).toContain("on conflict");
    expect(upsertWithoutLive.text).not.toContain('"live_activity_token" =');

    await store.upsertPushDevice({
      platform: "ios",
      deviceToken: "deadbeef",
      liveActivityToken: null,
    });
    const upsertWithNullLive = pool.calls[1]!;
    expect(upsertWithNullLive.text).toContain('"live_activity_token" =');
  });

  test("business queries do not run hand-written DDL for push_devices or rag_documents", async () => {
    const ragRow = [
      "rag-1",
      "docs/readme.md",
      "README",
      "text",
      "hash-1",
      2,
      { imported: true },
      NOW,
      NOW,
    ];
    const deviceRow = ["ios", "deadbeef", "live-1", NOW];
    const pool = new FakePool((call) => {
      if (call.text.includes('from "rag_documents"')) return { rows: [ragRow] };
      if (call.text.includes('from "push_devices"')) return { rows: [deviceRow] };
      return { rows: [] };
    });
    const store = storeWith(pool);

    const docs = await store.listRagDocuments();
    expect(docs[0]?.source).toBe("docs/readme.md");
    const devices = await store.listPushDevices();
    expect(devices[0]?.deviceToken).toBe("deadbeef");

    expect(pool.calls.some((call) => /CREATE\s+TABLE/i.test(call.text))).toBe(false);
  });

  test("versioned Drizzle migration is the sole complete DDL source for Matrix tables", () => {
    const sqlFiles = readdirSync(MATRIX_MIGRATIONS_FOLDER).filter((name) => name.endsWith(".sql"));
    expect(sqlFiles.length).toBeGreaterThan(0);
    const sql = sqlFiles
      .sort()
      .map((name) => readFileSync(join(MATRIX_MIGRATIONS_FOLDER, name), "utf8"))
      .join("\n");

    for (const table of [
      "sessions",
      "messages",
      "approval_requests",
      "rag_documents",
      "push_devices",
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "${table}"`);
    }
    for (const indexName of [
      "idx_sessions_updated_at",
      "idx_sessions_mode_updated",
      "idx_messages_session_created",
      "idx_messages_session_created_id",
      "idx_messages_pending_turns",
      "idx_messages_session_client_request",
      "idx_approval_requests_status",
      "idx_approval_requests_session_id",
      "idx_rag_documents_updated_at",
      "idx_push_devices_device_token",
    ]) {
      expect(sql).toContain(indexName);
    }
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS "idx_messages_session_client_request"/);
    expect(sql).toContain('UNIQUE("source")');
    expect(sql).toContain("messages_role_check");
    expect(sql).toContain("push_devices_platform_check");
    expect(sql).toContain("FOREIGN KEY (session_id) REFERENCES");
    // Must never define or alter Mastra-owned storage tables.
    expect(sql).not.toMatch(/\b(?:ALTER|DROP)\s+TABLE\s+"?(?:mastra_|ai_|workflow_|eval_)/i);
    expect(sql).not.toMatch(
      /CREATE\s+TABLE\s+(?:"|IF NOT EXISTS\s+"?)?(?:mastra_|ai_|workflow_|eval_)/i,
    );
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
    const closeStore = new MatrixPostgresStore(
      "postgres://unused",
      undefined,
      pool as unknown as Pool,
    );
    await closeStore.close();
    expect(pool.ended).toBe(true);
  });
});
