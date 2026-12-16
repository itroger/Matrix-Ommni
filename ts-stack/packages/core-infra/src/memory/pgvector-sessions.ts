import type {
  ClientPlatform,
  InteractionMode,
  Message,
  MessageRole,
  ModelTier,
  Session,
} from "@matrix-agent/shared-types";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { MatrixDb } from "../db/client.ts";
import { type MessageRow, messages, type SessionRow, sessions } from "../db/schema.ts";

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

/** Maps a `messages` Drizzle row onto the public `Message` shape. */
export function mapMessageRow(row: MessageRow): Message {
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role,
    mode: row.mode,
    platform: row.platform ?? undefined,
    content: row.content,
    metadata: { ...(row.metadata ?? {}) },
    createdAt: toIsoString(row.createdAt),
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

/**
 * Counts persisted rows for a session, optionally restricted to one role.
 * Used by the truncate route to resolve a client-side `deleteCount` into an
 * absolute cut without trusting the client's (possibly windowed) view.
 */
export async function countMessages(
  db: MatrixDb,
  sessionId: string,
  role?: MessageRole,
): Promise<number> {
  const condition = role
    ? and(eq(messages.sessionId, sessionId), eq(messages.role, role))
    : eq(messages.sessionId, sessionId);
  const [row] = await db.select({ count: count() }).from(messages).where(condition);
  return Number(row?.count ?? 0);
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

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export async function appendMessage(
  db: MatrixDb,
  input: {
    sessionId: string;
    role: MessageRole;
    mode: InteractionMode;
    platform?: ClientPlatform;
    content: string;
    metadata?: Record<string, unknown>;
  },
): Promise<Message> {
  const [row] = await db
    .insert(messages)
    .values({
      sessionId: input.sessionId,
      role: input.role,
      mode: input.mode,
      platform: input.platform ?? null,
      content: input.content,
      metadata: input.metadata ?? {},
    })
    .returning();
  await db.update(sessions).set({ updatedAt: sql`NOW()` }).where(eq(sessions.id, input.sessionId));
  return mapMessageRow(row!);
}

export async function listMessages(
  db: MatrixDb,
  sessionId: string,
  limit = 100,
): Promise<Message[]> {
  const recent = db
    .select()
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(desc(messages.createdAt))
    .limit(limit)
    .as("recent");
  const rows = await db.select().from(recent).orderBy(asc(recent.createdAt));
  return rows.map((row) => mapMessageRow(row));
}

export async function truncateMessages(
  db: MatrixDb,
  sessionId: string,
  keepCount: number,
): Promise<number> {
  const safeKeep = Math.max(0, Math.floor(keepCount));
  const toDelete = db
    .select({ id: messages.id })
    .from(messages)
    .where(eq(messages.sessionId, sessionId))
    .orderBy(asc(messages.createdAt), asc(messages.id))
    .offset(safeKeep);
  const deleted = await db
    .delete(messages)
    .where(inArray(messages.id, toDelete))
    .returning({ id: messages.id });
  await db.update(sessions).set({ updatedAt: sql`NOW()` }).where(eq(sessions.id, sessionId));
  return deleted.length;
}
