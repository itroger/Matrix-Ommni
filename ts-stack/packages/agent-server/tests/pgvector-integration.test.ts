import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { Pool } from "pg";

// ---------------------------------------------------------------------------
// Real-PostgreSQL integration tests (PostgreSQL 19 + pgvector).
//
// Skipped unless OMNI_PG_INTEGRATION_URL points at a live database, e.g.:
//
//   export OMNI_PG_INTEGRATION_URL="postgres://127.0.0.1:5432/omni_agent_ci"
//   psql -d omni_agent_ci -f infra/postgres/001_init.sql
//   bun test packages/agent-server/tests/pgvector-integration.test.ts
//
// The test suite itself applies the versioned Drizzle business migrations.
//
// CI provisions the database and runs this file on every push/PR. Locally,
// `bun run up` (start-all.sh) brings up the same PostgreSQL 19 + pgvector
// instance the dev server uses.
// ---------------------------------------------------------------------------

const DATABASE_URL = process.env.OMNI_PG_INTEGRATION_URL?.trim() ?? "";
const enabled = Boolean(DATABASE_URL);

describe.skipIf(!enabled)("MatrixPostgresStore against a live PostgreSQL + pgvector", () => {
  let pool: Pool;
  let store: MatrixPostgresStore;

  beforeAll(async () => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
    store = new MatrixPostgresStore(DATABASE_URL, undefined, pool);
    await store.migrate();
  });

  afterAll(async () => {
    await pool.end();
  });

  test("healthCheck connects and pgvector extension is installed", async () => {
    const health = await store.healthCheck();
    expect(health.ok).toBe(true);
    const { rows } = await pool.query<{ extversion: string }>(
      "SELECT extversion FROM pg_extension WHERE extname = 'vector'",
    );
    expect(rows.length).toBe(1);
  });

  test("session round trip: create → update → list → delete cascades messages", async () => {
    const session = await store.createSession({
      mode: "chat",
      title: "CI integration session",
      workspacePath: "/tmp/ci-workspace",
      modelTier: "local",
    });
    expect(session.mode).toBe("chat");
    expect(session.workspacePath).toBe("/tmp/ci-workspace");

    await store.updateOpenCodeSessionId(session.id, "ses_ci_opencode_1");
    const fetched = await store.getSession(session.id);
    expect(fetched?.opencodeSessionId).toBe("ses_ci_opencode_1");

    const listed = await store.listSessions(50, "chat");
    expect(listed.some((s) => s.id === session.id)).toBe(true);

    const message = await store.appendMessage({
      sessionId: session.id,
      role: "user",
      mode: "chat",
      platform: "cli",
      content: "hello from CI",
    });
    expect(message.content).toBe("hello from CI");
    expect(await store.countMessages(session.id)).toBe(1);

    expect(await store.deleteSession(session.id)).toBe(true);
    // ON DELETE CASCADE must remove the session's messages too.
    expect(await store.countMessages(session.id)).toBe(0);
    expect(await store.getSession(session.id)).toBeNull();
  });

  test("queued user message is ordered after the previous assistant reply once it starts", async () => {
    const session = await store.createSession({
      mode: "chat",
      title: "CI queued ordering session",
      modelTier: "local",
    });
    const wait = () => new Promise((resolve) => setTimeout(resolve, 10));

    try {
      const firstUser = await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: "chat",
        platform: "web",
        content: "first prompt",
        metadata: { turnId: "turn-1", turnState: "running" },
      });
      await wait();

      // A follow-up prompt is persisted immediately at enqueue time, while the
      // active turn's assistant reply has not been written yet.
      const queuedUser = await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: "chat",
        platform: "web",
        content: "queued prompt",
        metadata: { turnId: "turn-2", turnState: "queued" },
      });
      await wait();

      // Queued rows are hidden from transcript snapshots until they start.
      const beforeStart = await store.listMessages(session.id, 10);
      expect(beforeStart.map((m) => m.content)).toEqual(["first prompt"]);

      await store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        mode: "chat",
        platform: "web",
        content: "first answer",
        metadata: { engine: "mastra", turnId: "turn-1" },
      });
      await wait();

      // Transitioning the queued turn to running refreshes its createdAt.
      await store.updateMessageMetadata(
        queuedUser.id,
        { turnState: "running" },
        { touchCreatedAt: true },
      );
      await wait();
      await store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        mode: "chat",
        platform: "web",
        content: "queued answer",
        metadata: { engine: "mastra", turnId: "turn-2" },
      });

      const history = await store.listMessages(session.id, 10);
      expect(history.map((m) => m.content)).toEqual([
        firstUser.content,
        "first answer",
        queuedUser.content,
        "queued answer",
      ]);
    } finally {
      await store.deleteSession(session.id);
    }
  });

  test("database enforces clientRequestId idempotency per session", async () => {
    const session = await store.createSession({
      mode: "chat",
      title: "CI idempotency constraint session",
      modelTier: "local",
    });
    try {
      await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: "chat",
        platform: "web",
        content: "first",
        metadata: { clientRequestId: "ci-dup-key" },
      });
      await expect(
        store.appendMessage({
          sessionId: session.id,
          role: "user",
          mode: "chat",
          platform: "web",
          content: "duplicate",
          metadata: { clientRequestId: "ci-dup-key" },
        }),
      ).rejects.toThrow();
      const history = await store.listMessages(session.id, 10);
      expect(history.map((m) => m.content)).toEqual(["first"]);
    } finally {
      await store.deleteSession(session.id);
    }
  });

  test("approval request lifecycle: pending → approved, expired sweep", async () => {
    const session = await store.createSession({
      mode: "code",
      title: "CI approval session",
      modelTier: "local",
    });

    const request = await store.createApprovalRequest({
      sessionId: session.id,
      engine: "mastra",
      toolName: "shell",
      riskLevel: "high",
      summary: "rm -rf /tmp/scratch",
      payload: { command: "rm -rf /tmp/scratch" },
    });
    expect(request.status).toBe("pending");

    const pending = await store.listPendingApprovals();
    expect(pending.some((r) => r.id === request.id)).toBe(true);

    const resolved = await store.resolveApprovalRequest({
      id: request.id,
      status: "approved",
      decidedByPlatform: "web",
    });
    expect(resolved?.status).toBe("approved");
    expect(resolved?.decidedByPlatform).toBe("web");

    const afterResolve = await store.listPendingApprovals();
    expect(afterResolve.some((r) => r.id === request.id)).toBe(false);

    // Stale-expiry sweep is a no-op once everything is decided.
    expect(await store.expireStaleApprovals()).toBe(0);

    await store.deleteSession(session.id);
  });
});
