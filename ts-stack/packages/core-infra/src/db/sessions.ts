import type { InteractionMode, ModelTier, Session } from "@matrix-agent/shared-types";
import { desc, eq, sql } from "drizzle-orm";
import type { MatrixDb } from "./client.ts";
import { type SessionRow, sessions } from "./schema.ts";

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Maps a `sessions` Drizzle row onto the public `Session` shape. */
export function mapSessionRow(row: SessionRow): Session {
  return {
    id: row.id,
    mode: row.mode,
    title: row.title,
    workspacePath: row.workspacePath ?? null,
    mastraThreadId: row.mastraThreadId ?? null,
    opencodeSessionId: row.opencodeSessionId ?? null,
    modelTier: row.modelTier,
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export async function createSession(
  db: MatrixDb,
  input: {
    mode: InteractionMode;
    title: string;
    workspacePath?: string | null;
    modelTier: ModelTier;
  },
): Promise<Session> {
  // Align `sessions.id` and `sessions.mastra_thread_id` so the session row
  // maps 1-to-1 to `@mastra/memory`'s `mastra_threads.id`.
  const sessionId = crypto.randomUUID();

  const [row] = await db
    .insert(sessions)
    .values({
      id: sessionId,
      mode: input.mode,
      title: input.title,
      workspacePath: input.workspacePath ?? null,
      mastraThreadId: sessionId,
      opencodeSessionId: null,
      modelTier: input.modelTier,
    })
    .returning();
  return mapSessionRow(row!);
}

export async function updateOpenCodeSessionId(
  db: MatrixDb,
  sessionId: string,
  opencodeSessionId: string,
): Promise<void> {
  await db
    .update(sessions)
    .set({
      opencodeSessionId,
      updatedAt: sql`NOW()`,
    })
    .where(eq(sessions.id, sessionId));
}

export async function getSession(db: MatrixDb, sessionId: string): Promise<Session | null> {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  return row ? mapSessionRow(row) : null;
}

export async function listSessions(
  db: MatrixDb,
  limit = 50,
  mode?: InteractionMode,
): Promise<Session[]> {
  const rows = mode
    ? await db
        .select()
        .from(sessions)
        .where(eq(sessions.mode, mode))
        .orderBy(desc(sessions.updatedAt))
        .limit(limit)
    : await db.select().from(sessions).orderBy(desc(sessions.updatedAt)).limit(limit);
  return rows.map((row) => mapSessionRow(row));
}

export async function updateSessionMode(
  db: MatrixDb,
  sessionId: string,
  mode: InteractionMode,
  workspacePath?: string,
): Promise<Session | null> {
  const [row] = await db
    .update(sessions)
    .set({
      mode,
      ...(workspacePath !== undefined ? { workspacePath } : {}),
      updatedAt: sql`NOW()`,
    })
    .where(eq(sessions.id, sessionId))
    .returning();
  return row ? mapSessionRow(row) : null;
}

export async function renameSession(
  db: MatrixDb,
  sessionId: string,
  title: string,
): Promise<Session | null> {
  const [row] = await db
    .update(sessions)
    .set({
      title,
      updatedAt: sql`NOW()`,
    })
    .where(eq(sessions.id, sessionId))
    .returning();
  return row ? mapSessionRow(row) : null;
}

export async function updateSessionWorkspace(
  db: MatrixDb,
  sessionId: string,
  workspacePath: string,
): Promise<Session | null> {
  const [row] = await db
    .update(sessions)
    .set({
      workspacePath,
      updatedAt: sql`NOW()`,
    })
    .where(eq(sessions.id, sessionId))
    .returning();
  return row ? mapSessionRow(row) : null;
}

export async function deleteSession(db: MatrixDb, sessionId: string): Promise<boolean> {
  const deleted = await db
    .delete(sessions)
    .where(eq(sessions.id, sessionId))
    .returning({ id: sessions.id });
  return deleted.length > 0;
}
