import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import {
  createDb,
  MATRIX_MIGRATIONS_FOLDER,
  MatrixPostgresStore,
  migrateMatrixDatabase,
} from "@matrix-agent/core-infra";
import { Pool } from "pg";

// ---------------------------------------------------------------------------
// Isolated PostgreSQL migration tests (real Drizzle Migrator path).
//
// Run locally or in CI through `infra/scripts/with-ephemeral-postgres.sh`,
// which starts a throwaway PostgreSQL cluster in a temp directory and sets:
//   OMNI_PG_INTEGRATION_URL
//   MATRIX_PG_ISOLATED_INSTANCE=1
//   MATRIX_PG_TEST_INSTANCE_DIR=<ephemeral data directory>
//   MATRIX_PG_TEST_ADMIN_URL=postgres://.../postgres
//
// These tests create/drop temporary databases, so they refuse to run unless
// the connected server's data_directory matches the declared ephemeral path.
// Skipped in the ordinary unit-test run.
// ---------------------------------------------------------------------------

const RAW_URL = process.env.OMNI_PG_INTEGRATION_URL?.trim() ?? "";
const ISOLATED_FLAG = process.env.MATRIX_PG_ISOLATED_INSTANCE === "1";
const EXPECTED_DATA_DIR = process.env.MATRIX_PG_TEST_INSTANCE_DIR?.trim() ?? "";
const enabled = Boolean(RAW_URL && ISOLATED_FLAG && EXPECTED_DATA_DIR);

const JOURNAL_PATH = join(MATRIX_MIGRATIONS_FOLDER, "meta", "_journal.json");

function databaseUrlFor(name: string): string {
  const url = new URL(RAW_URL);
  url.pathname = `/${name}`;
  return url.toString();
}

function adminUrl(): string {
  const configured = process.env.MATRIX_PG_TEST_ADMIN_URL?.trim();
  if (configured) return configured;
  return databaseUrlFor("postgres");
}

describe.skipIf(!enabled)("Drizzle migrations against an isolated PostgreSQL instance", () => {
  let adminPool: Pool;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: adminUrl(), max: 5 });
    const { rows } = await adminPool.query<{ data_directory: string }>("SHOW data_directory");
    const actual = realpathSync(rows[0]!.data_directory);
    const expected = realpathSync(EXPECTED_DATA_DIR);
    if (actual !== expected) {
      throw new Error(
        `Refusing destructive migration tests: connected PostgreSQL data_directory "${actual}" ` +
          `does not match the ephemeral test instance "${expected}".`,
      );
    }
  });

  afterAll(async () => {
    await adminPool?.end();
  });

  async function withFreshDatabase(
    run: (ctx: { url: string; pool: Pool }) => Promise<void>,
  ): Promise<void> {
    const dbName = `matrix_mig_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    await adminPool.query(`CREATE DATABASE "${dbName}"`);
    const pool = new Pool({ connectionString: databaseUrlFor(dbName), max: 6 });
    try {
      await pool.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp"');
      await pool.query('CREATE EXTENSION IF NOT EXISTS "vector"');
      await run({ url: databaseUrlFor(dbName), pool });
    } finally {
      await pool.end().catch(() => {});
      await adminPool.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    }
  }

  async function publicTables(pool: Pool): Promise<string[]> {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
        ORDER BY table_name`,
    );
    return rows.map((row) => row.table_name);
  }

  async function columnNames(pool: Pool, table: string): Promise<string[]> {
    const { rows } = await pool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1
        ORDER BY column_name`,
      [table],
    );
    return rows.map((row) => row.column_name);
  }

  async function ledgerRows(pool: Pool): Promise<Array<{ hash: string; created_at: string }>> {
    const { rows } = await pool.query<{ hash: string; created_at: string }>(
      `SELECT hash, created_at::text AS created_at
         FROM drizzle.__drizzle_migrations
        ORDER BY id`,
    );
    return rows;
  }

  test("fresh database initializes through the production Drizzle Migrator", async () => {
    const journal = JSON.parse(readFileSync(JOURNAL_PATH, "utf8")) as {
      entries: Array<{ tag: string; when: number }>;
    };
    const baselineSql = readFileSync(
      join(MATRIX_MIGRATIONS_FOLDER, "0000_matrix_business_baseline.sql"),
      "utf8",
    );
    const expectedHash = createHash("sha256").update(baselineSql).digest("hex");

    await withFreshDatabase(async ({ url, pool }) => {
      expect(await publicTables(pool)).toEqual([]);
      const store = new MatrixPostgresStore(url, undefined, pool);
      await store.migrate();

      expect(await publicTables(pool)).toEqual([
        "approval_requests",
        "messages",
        "push_devices",
        "rag_documents",
        "sessions",
      ]);
      const ledger = await ledgerRows(pool);
      expect(ledger).toHaveLength(journal.entries.length);
      expect(ledger[0]).toEqual({
        hash: expectedHash,
        created_at: String(journal.entries[0]!.when),
      });

      const session = await store.createSession({
        mode: "code",
        title: "Fresh migration session",
        workspacePath: "/tmp/fresh",
        modelTier: "local",
      });
      const message = await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: "code",
        platform: "web",
        content: "created through migrated tables",
        metadata: { clientRequestId: "fresh-key" },
      });
      expect(message.content).toBe("created through migrated tables");
      expect(await store.countMessages(session.id)).toBe(1);
      await expect(
        store.appendMessage({
          sessionId: session.id,
          role: "user",
          mode: "code",
          platform: "web",
          content: "duplicate",
          metadata: { clientRequestId: "fresh-key" },
        }),
      ).rejects.toThrow();

      const { rows: mastraTables } = await pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'mastra_%'`,
      );
      expect(mastraTables).toEqual([]);
    });
  });

  test("legacy hand-written database upgrades in place through the Migrator without data loss", async () => {
    await withFreshDatabase(async ({ url, pool }) => {
      await pool.query(`
        CREATE TABLE "sessions" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "mode" text NOT NULL DEFAULT 'chat',
          "title" text NOT NULL DEFAULT 'Legacy Session',
          "workspace_path" text,
          "model_tier" text NOT NULL DEFAULT 'local',
          "created_at" timestamptz NOT NULL DEFAULT now(),
          "updated_at" timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE "messages" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "session_id" uuid NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE,
          "role" text NOT NULL,
          "mode" text NOT NULL,
          "content" text NOT NULL,
          "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
          "created_at" timestamptz NOT NULL DEFAULT now()
        );
        CREATE INDEX "idx_messages_session_client_request"
          ON "messages" ("session_id", ("metadata"->>'clientRequestId'));
        CREATE TABLE "approval_requests" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "session_id" uuid NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE,
          "engine" text NOT NULL,
          "tool_name" text NOT NULL,
          "risk_level" text NOT NULL,
          "summary" text NOT NULL
        );
        CREATE TABLE "rag_documents" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "source" text NOT NULL,
          "title" text NOT NULL,
          "content_hash" text NOT NULL
        );
        CREATE TABLE "push_devices" (
          "platform" text NOT NULL,
          "device_token" text NOT NULL,
          PRIMARY KEY ("platform", "device_token")
        );
        INSERT INTO "sessions" ("id", "mode", "title", "workspace_path", "model_tier")
          VALUES ('11111111-1111-4111-8111-111111111111', 'code', 'Legacy session', '/tmp/legacy', 'cloud-fast');
        INSERT INTO "messages" ("id", "session_id", "role", "mode", "content", "metadata")
          VALUES
            ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 'user', 'code', 'legacy one', '{"clientRequestId":"legacy-key-1"}'::jsonb),
            ('33333333-3333-4333-8333-333333333333', '11111111-1111-4111-8111-111111111111', 'user', 'code', 'legacy two', '{"clientRequestId":"legacy-key-2"}'::jsonb);
        INSERT INTO "approval_requests" ("id", "session_id", "engine", "tool_name", "risk_level", "summary")
          VALUES ('44444444-4444-4444-8444-444444444444', '11111111-1111-4111-8111-111111111111', 'opencode', 'opencode_command', 'high', 'legacy approval');
        INSERT INTO "rag_documents" ("id", "source", "title", "content_hash")
          VALUES ('55555555-5555-4555-8555-555555555555', 'legacy/doc.md', 'Legacy doc', 'hash-legacy');
        INSERT INTO "push_devices" ("platform", "device_token")
          VALUES ('ios', 'legacy-device-token');
      `);

      const store = new MatrixPostgresStore(url, undefined, pool);
      await store.migrate();

      expect(await ledgerRows(pool)).toHaveLength(1);
      expect(await publicTables(pool)).toEqual([
        "approval_requests",
        "messages",
        "push_devices",
        "rag_documents",
        "sessions",
      ]);

      const session = await store.getSession("11111111-1111-4111-8111-111111111111");
      expect(session).toMatchObject({
        mode: "code",
        title: "Legacy session",
        workspacePath: "/tmp/legacy",
        modelTier: "cloud-fast",
        mastraThreadId: null,
        opencodeSessionId: null,
      });
      const messages = await store.listMessages("11111111-1111-4111-8111-111111111111", 10);
      expect(messages.map((message) => message.content)).toEqual(["legacy one", "legacy two"]);
      expect(messages.map((message) => message.platform)).toEqual([undefined, undefined]);
      expect(messages[0]?.metadata).toEqual({ clientRequestId: "legacy-key-1" });

      const { rows: approvalRows } = await pool.query<{
        status: string;
        payload: Record<string, unknown>;
        decided_by_platform: string | null;
      }>(
        `SELECT status, payload, decided_by_platform
           FROM approval_requests
          WHERE id = '44444444-4444-4444-8444-444444444444'`,
      );
      expect(approvalRows[0]).toEqual({
        status: "pending",
        payload: {},
        decided_by_platform: null,
      });
      const { rows: ragRows } = await pool.query<{
        source: string;
        doc_type: string;
        chunk_count: number;
      }>(
        `SELECT source, doc_type, chunk_count
           FROM rag_documents
          WHERE id = '55555555-5555-4555-8555-555555555555'`,
      );
      expect(ragRows[0]).toEqual({ source: "legacy/doc.md", doc_type: "text", chunk_count: 0 });
      const { rows: deviceRows } = await pool.query<{
        device_token: string;
        live_activity_token: string | null;
      }>(`SELECT device_token, live_activity_token FROM push_devices`);
      expect(deviceRows).toEqual([
        { device_token: "legacy-device-token", live_activity_token: null },
      ]);

      const { rows: legacyIndex } = await pool.query<{ indisunique: boolean; def: string }>(
        `SELECT i.indisunique, pg_get_indexdef(c.oid) AS def
           FROM pg_class c
           JOIN pg_index i ON i.indexrelid = c.oid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'idx_messages_session_client_request'`,
      );
      expect(legacyIndex[0]?.indisunique).toBe(true);
      expect(legacyIndex[0]?.def).toContain("WHERE");
      expect(legacyIndex[0]?.def).toContain("clientRequestId");
      await expect(
        pool.query(
          `INSERT INTO "messages" ("session_id", "role", "mode", "content", "metadata")
           VALUES ('11111111-1111-4111-8111-111111111111', 'user', 'code', 'dup', '{"clientRequestId":"legacy-key-1"}'::jsonb)`,
        ),
      ).rejects.toThrow();
    });
  });

  test("repeated migrations are ledger-idempotent and preserve data and table identity", async () => {
    await withFreshDatabase(async ({ url, pool }) => {
      const store = new MatrixPostgresStore(url, undefined, pool);
      await store.migrate();
      const ledgerBefore = await ledgerRows(pool);
      const session = await store.createSession({
        mode: "chat",
        title: "Keep me",
        modelTier: "local",
      });
      const message = await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: "chat",
        platform: "cli",
        content: "preserved across reruns",
      });
      const { rows: oidsBefore } = await pool.query<{ relname: string; oid: string }>(
        `SELECT c.relname, c.oid::text AS oid
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
          ORDER BY c.relname`,
      );

      // Re-run through the exported production migrator directly.
      await migrateMatrixDatabase(store.getDb());
      // Simulate another process/restart opening a separate pool and calling
      // MatrixPostgresStore.migrate() again.
      const restartPool = new Pool({ connectionString: url, max: 2 });
      const restarted = new MatrixPostgresStore(url, undefined, restartPool);
      try {
        await restarted.migrate();
      } finally {
        await restarted.close();
      }

      expect(await ledgerRows(pool)).toEqual(ledgerBefore);
      expect(await store.getSession(session.id)).toMatchObject({
        id: session.id,
        title: "Keep me",
      });
      const messages = await store.listMessages(session.id, 10);
      expect(messages.map((entry) => entry.id)).toEqual([message.id]);
      const { rows: oidsAfter } = await pool.query<{ relname: string; oid: string }>(
        `SELECT c.relname, c.oid::text AS oid
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
          ORDER BY c.relname`,
      );
      expect(oidsAfter).toEqual(oidsBefore);
    });
  });

  test("a failing migration rolls back all DDL and ledger writes, then succeeds after data is fixed", async () => {
    await withFreshDatabase(async ({ url, pool }) => {
      await pool.query(`
        CREATE TABLE "sessions" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "created_at" timestamptz NOT NULL DEFAULT now(),
          "updated_at" timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE "messages" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
          "session_id" uuid NOT NULL,
          "role" text NOT NULL,
          "mode" text NOT NULL,
          "content" text NOT NULL,
          "metadata" jsonb NOT NULL DEFAULT '{}'::jsonb,
          "created_at" timestamptz NOT NULL DEFAULT now()
        );
        INSERT INTO "sessions" ("id")
          VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
        INSERT INTO "messages" ("session_id", "role", "mode", "content", "metadata")
          VALUES
            ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'user', 'code', 'dup one', '{"clientRequestId":"dup-key"}'::jsonb),
            ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'user', 'code', 'dup two', '{"clientRequestId":"dup-key"}'::jsonb);
      `);

      let migrationError: unknown;
      try {
        await migrateMatrixDatabase(createDb(pool));
      } catch (err) {
        migrationError = err;
      }
      expect(migrationError).toBeDefined();
      const errorMessages: string[] = [];
      let cursor: unknown = migrationError;
      while (cursor instanceof Error && !errorMessages.includes(cursor.message)) {
        errorMessages.push(cursor.message);
        cursor = cursor.cause;
      }
      expect(errorMessages.join("\n")).toMatch(/Matrix migration aborted: 1 duplicate/);

      expect(await ledgerRows(pool)).toEqual([]);
      const sessionColumns = await columnNames(pool, "sessions");
      expect(sessionColumns).toEqual(["created_at", "id", "updated_at"]);
      expect(await publicTables(pool)).toEqual(["messages", "sessions"]);
      const { rows: triggerFunction } = await pool.query<{ proname: string }>(
        `SELECT proname FROM pg_proc WHERE proname = 'set_updated_at'`,
      );
      expect(triggerFunction).toEqual([]);
      const { rows: duplicateRows } = await pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM messages WHERE metadata->>'clientRequestId' = 'dup-key'`,
      );
      expect(duplicateRows[0]?.count).toBe("2");

      // Resolve the duplicate data, then the same production Migrator path can
      // retry cleanly.
      await pool.query(
        `UPDATE "messages"
            SET "metadata" = '{"clientRequestId":"dup-key-2"}'::jsonb
          WHERE "content" = 'dup two'`,
      );
      const store = new MatrixPostgresStore(url, undefined, pool);
      await store.migrate();
      expect(await ledgerRows(pool)).toHaveLength(1);
      const messages = await store.listMessages("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", 10);
      expect(messages.map((message) => message.content).sort()).toEqual(["dup one", "dup two"]);
    });
  });

  test("indexes and constraints are complete and enforce behavior after migration", async () => {
    await withFreshDatabase(async ({ url, pool }) => {
      const store = new MatrixPostgresStore(url, undefined, pool);
      await store.migrate();

      const { rows: indexes } = await pool.query<{
        relname: string;
        indisunique: boolean;
        def: string;
      }>(
        `SELECT c.relname, i.indisunique, pg_get_indexdef(c.oid) AS def
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_index i ON i.indexrelid = c.oid
          WHERE n.nspname = 'public' AND c.relkind = 'i'`,
      );
      const indexMap = new Map(indexes.map((row) => [row.relname, row]));
      for (const expected of [
        "idx_sessions_updated_at",
        "idx_sessions_mode_updated",
        "idx_messages_session_created",
        "idx_messages_session_created_id",
        "idx_messages_pending_turns",
        "idx_approval_requests_status",
        "idx_approval_requests_session_id",
        "idx_rag_documents_updated_at",
        "idx_push_devices_device_token",
      ]) {
        expect(indexMap.has(expected), `missing index ${expected}`).toBe(true);
      }
      const pendingIndex = indexMap.get("idx_messages_pending_turns")!;
      expect(pendingIndex.indisunique).toBe(false);
      expect(pendingIndex.def).toContain("WHERE");
      expect(pendingIndex.def).toContain("queued");
      expect(pendingIndex.def).toContain("running");

      const uniqueIdempotencyIndex = indexMap.get("idx_messages_session_client_request")!;
      expect(uniqueIdempotencyIndex.indisunique).toBe(true);
      expect(uniqueIdempotencyIndex.def).toContain("UNIQUE INDEX");
      expect(uniqueIdempotencyIndex.def).toContain("clientRequestId");
      expect(uniqueIdempotencyIndex.def).toContain("WHERE");
      expect(uniqueIdempotencyIndex.def).toContain("role = 'user'");

      const { rows: constraints } = await pool.query<{
        table_name: string;
        conname: string;
        contype: string;
        def: string;
      }>(
        `SELECT t.relname AS table_name, c.conname, c.contype, pg_get_constraintdef(c.oid) AS def
           FROM pg_constraint c
           JOIN pg_class t ON t.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'public'`,
      );
      const byName = new Map(constraints.map((row) => [row.conname, row]));
      for (const check of [
        "sessions_mode_check",
        "sessions_model_tier_check",
        "messages_role_check",
        "messages_mode_check",
        "messages_platform_check",
        "approval_requests_engine_check",
        "approval_requests_risk_level_check",
        "approval_requests_status_check",
        "approval_requests_decided_by_platform_check",
        "push_devices_platform_check",
      ]) {
        expect(byName.get(check)?.contype, `missing check ${check}`).toBe("c");
      }
      for (const fk of [
        "messages_session_id_sessions_id_fk",
        "approval_requests_session_id_sessions_id_fk",
      ]) {
        const constraint = byName.get(fk);
        expect(constraint?.contype, `missing fk ${fk}`).toBe("f");
        expect(constraint?.def).toContain("ON DELETE CASCADE");
      }
      const ragUnique = byName.get("rag_documents_source_unique");
      expect(ragUnique?.contype).toBe("u");
      expect(ragUnique?.def).toContain("UNIQUE (source)");
      expect(byName.get("push_devices_platform_device_token_pk")?.contype).toBe("p");

      const session = await store.createSession({
        mode: "chat",
        title: "Constraint session",
        modelTier: "local",
      });
      const secondSession = await store.createSession({
        mode: "chat",
        title: "Other session",
        modelTier: "local",
      });
      await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: "chat",
        platform: "web",
        content: "first",
        metadata: { clientRequestId: "shared-key" },
      });
      // Partial unique index is scoped by session and only applies to user rows
      // with a clientRequestId.
      await expect(
        store.appendMessage({
          sessionId: session.id,
          role: "user",
          mode: "chat",
          platform: "web",
          content: "same session duplicate",
          metadata: { clientRequestId: "shared-key" },
        }),
      ).rejects.toThrow();
      await store.appendMessage({
        sessionId: secondSession.id,
        role: "user",
        mode: "chat",
        platform: "web",
        content: "other session same key",
        metadata: { clientRequestId: "shared-key" },
      });
      await store.appendMessage({
        sessionId: session.id,
        role: "assistant",
        mode: "chat",
        platform: "web",
        content: "assistant with same key metadata",
        metadata: { clientRequestId: "shared-key" },
      });

      await expect(
        pool.query(
          `INSERT INTO "sessions" ("mode", "title", "model_tier") VALUES ('invalid', 'x', 'local')`,
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO "sessions" ("mode", "title", "model_tier") VALUES ('chat', 'x', 'auto')`,
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO "messages" ("session_id", "role", "mode", "platform", "content") VALUES ($1, 'bad', 'chat', 'web', 'x')`,
          [session.id],
        ),
      ).rejects.toThrow();
      await expect(
        pool.query(
          `INSERT INTO "rag_documents" ("source", "title", "content_hash") VALUES ('dup/source', 'a', 'h')`,
        ),
      ).resolves.toBeDefined();
      await expect(
        pool.query(
          `INSERT INTO "rag_documents" ("source", "title", "content_hash") VALUES ('dup/source', 'b', 'h2')`,
        ),
      ).rejects.toThrow();

      await pool.query(
        `UPDATE "sessions"
            SET "updated_at" = '2000-01-01T00:00:00Z'::timestamptz, "title" = 'Trigger updated'
          WHERE "id" = $1`,
        [session.id],
      );
      const { rows: triggerRows } = await pool.query<{ title: string; updated_at: string }>(
        `SELECT title, updated_at::text AS updated_at FROM sessions WHERE id = $1`,
        [session.id],
      );
      expect(triggerRows[0]?.title).toBe("Trigger updated");
      expect(Date.parse(triggerRows[0]!.updated_at)).toBeGreaterThan(
        Date.parse("2020-01-01T00:00:00Z"),
      );

      await expect(store.deleteSession(session.id)).resolves.toBe(true);
      expect(await store.countMessages(session.id)).toBe(0);
    });
  });

  test("Mastra-owned tables and data remain untouched by Matrix migrations", async () => {
    await withFreshDatabase(async ({ url, pool }) => {
      await pool.query(`
        CREATE TABLE "mastra_threads" (
          "id" text PRIMARY KEY NOT NULL,
          "resource_id" text NOT NULL,
          "title" text,
          "metadata" jsonb DEFAULT '{}'::jsonb,
          "created_at" timestamptz DEFAULT now() NOT NULL
        );
        CREATE INDEX "mastra_threads_resource_idx" ON "mastra_threads" ("resource_id");
        CREATE TABLE "mastra_messages" (
          "id" text PRIMARY KEY NOT NULL,
          "thread_id" text NOT NULL REFERENCES "mastra_threads"("id") ON DELETE CASCADE,
          "content" text NOT NULL,
          "created_at" timestamptz DEFAULT now() NOT NULL
        );
        INSERT INTO "mastra_threads" ("id", "resource_id", "title", "metadata")
          VALUES ('mastra-thread-sentinel', 'mastra-resource', 'Mastra sentinel', '{"owner":"mastra"}'::jsonb);
        INSERT INTO "mastra_messages" ("id", "thread_id", "content")
          VALUES ('mastra-message-sentinel', 'mastra-thread-sentinel', 'Mastra-owned row');
      `);

      const mastraSnapshot = async () => {
        const { rows: columns } = await pool.query<{
          table_name: string;
          column_name: string;
          data_type: string;
          is_nullable: string;
          column_default: string | null;
        }>(
          `SELECT table_name, column_name, data_type, is_nullable, column_default
             FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name LIKE 'mastra_%'
            ORDER BY table_name, ordinal_position`,
        );
        const { rows: threads } = await pool.query(
          `SELECT id, resource_id, title, metadata, created_at::text AS created_at
             FROM "mastra_threads" ORDER BY id`,
        );
        const { rows: messages } = await pool.query(
          `SELECT id, thread_id, content, created_at::text AS created_at
             FROM "mastra_messages" ORDER BY id`,
        );
        const { rows: indexes } = await pool.query<{ indexname: string; indexdef: string }>(
          `SELECT indexname, indexdef
             FROM pg_indexes
            WHERE schemaname = 'public' AND tablename LIKE 'mastra_%'
            ORDER BY indexname`,
        );
        return { columns, threads, messages, indexes };
      };

      const before = await mastraSnapshot();
      const store = new MatrixPostgresStore(url, undefined, pool);
      await store.migrate();
      const restartPool = new Pool({ connectionString: url, max: 2 });
      const restarted = new MatrixPostgresStore(url, undefined, restartPool);
      try {
        await restarted.migrate();
      } finally {
        await restarted.close();
      }
      const after = await mastraSnapshot();

      expect(after).toEqual(before);
      const tables = await publicTables(pool);
      expect(tables).toContain("mastra_threads");
      expect(tables).toContain("mastra_messages");
      expect(tables).toContain("sessions");
      expect(tables.filter((name) => name.startsWith("mastra_"))).toEqual([
        "mastra_messages",
        "mastra_threads",
      ]);
    });
  });
});
