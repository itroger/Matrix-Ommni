import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { PgVectorStore } from "@matrix-agent/core-infra";

// ---------------------------------------------------------------------------
// Real-PostgreSQL integration tests (PostgreSQL 16 + pgvector).
//
// Skipped unless OMNI_PG_INTEGRATION_URL points at a live database, e.g.:
//
//   export OMNI_PG_INTEGRATION_URL="postgres://127.0.0.1:5432/omni_agent_ci"
//   psql -d omni_agent_ci -f infra/postgres/001_init.sql
//   bun test packages/agent-server/tests/pgvector-integration.test.ts
//
// CI provisions the database and runs this file on every push/PR. Locally,
// `bun run up` (start-all.sh) brings up the same PostgreSQL 16 + pgvector
// instance the dev server uses.
// ---------------------------------------------------------------------------

const DATABASE_URL = process.env.OMNI_PG_INTEGRATION_URL?.trim() ?? "";
const enabled = Boolean(DATABASE_URL);

/** Deterministic unit vector of the pgvector column width (2304). */
function unitVector(dim = 2304): number[] {
  const norm = Math.sqrt(dim);
  return new Array<number>(dim).fill(1 / norm);
}

describe.skipIf(!enabled)("PgVectorStore against a live PostgreSQL + pgvector", () => {
  let pool: Pool;
  let store: PgVectorStore;

  beforeAll(() => {
    pool = new Pool({ connectionString: DATABASE_URL, max: 5 });
    store = new PgVectorStore(DATABASE_URL, undefined, pool);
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

  test("approval request lifecycle: pending → approved, expired sweep", async () => {
    const session = await store.createSession({
      mode: "code",
      title: "CI approval session",
      modelTier: "auto",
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

  test("memory vector round trip: save embedding, cosine search finds it", async () => {
    const embedding = unitVector();
    const entry = await store.saveMemory({
      sourceMode: "chat",
      kind: "fact",
      content: "CI integration memory entry",
      embedding,
      importance: 0.9,
    });
    expect(entry.content).toBe("CI integration memory entry");

    // Same vector → cosine similarity ≈ 1, must be the top hit.
    const hits = await store.searchMemoriesByVector(unitVector(), { limit: 5, minSimilarity: 0.99 });
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]!.id).toBe(entry.id);
    expect(hits[0]!.similarity ?? 0).toBeGreaterThan(0.99);

    const recent = await store.listRecentMemories({ limit: 10 });
    expect(recent.some((m) => m.id === entry.id)).toBe(true);
  });
});
