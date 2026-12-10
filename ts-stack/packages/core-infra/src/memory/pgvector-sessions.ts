import type { Pool } from "pg";
import type {
  ClientPlatform,
  InteractionMode,
  Message,
  MessageRole,
  ModelTier,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";

/** Maps a `sessions` row onto the public `Session` shape. */
export function mapSessionRow(row: Record<string, unknown>): Session {
  const mode = row.mode as InteractionMode;
  const rawTier = String(row.model_tier ?? "local");
  const modelTier: ModelTier =
    rawTier === "local" || rawTier === "cloud-fast" || rawTier === "cloud-reasoning"
      ? rawTier
      : mode === "code"
        ? "cloud-fast"
        : "local";
  return {
    id: String(row.id),
    mode,
    title: String(row.title),
    workspacePath: row.workspace_path ? String(row.workspace_path) : null,
    mastraThreadId: row.mastra_thread_id ? String(row.mastra_thread_id) : null,
    opencodeSessionId: row.opencode_session_id ? String(row.opencode_session_id) : null,
    modelTier,
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

/**
 * Rebuilds the ordered parts of an assistant row persisted before
 * `metadata.parts` existed. Only the server read boundary needs this: every
 * client/render path consumes `metadata.parts` unconditionally.
 */
function legacyAssistantParts(
  id: string,
  content: string,
  metadata: Record<string, unknown>,
): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  const reasoning = typeof metadata.reasoning === "string" ? metadata.reasoning : "";
  if (reasoning) {
    parts.push({ kind: "reasoning", partId: `${id}:reasoning`, text: reasoning });
  }

  const rawTools = Array.isArray(metadata.tools) ? metadata.tools : [];
  rawTools.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const tool = raw as Record<string, unknown>;
    const callId =
      typeof tool.callId === "string" && tool.callId ? tool.callId : `${id}:tool:${index}`;
    const status =
      tool.status === "error" || tool.status === "running" ? tool.status : "success";
    const args =
      tool.args && typeof tool.args === "object" && !Array.isArray(tool.args)
        ? (tool.args as Record<string, unknown>)
        : {};
    parts.push({
      kind: "tool",
      partId: callId,
      callId,
      toolName: typeof tool.toolName === "string" ? tool.toolName : "tool",
      args,
      status,
      ...(tool.result !== undefined ? { result: tool.result } : {}),
      startedAt: typeof tool.startedAt === "string" ? tool.startedAt : new Date(0).toISOString(),
      ...(typeof tool.completedAt === "string" ? { completedAt: tool.completedAt } : {}),
    });
  });

  if (content) {
    parts.push({ kind: "text", partId: `${id}:content`, text: content });
  }
  return parts;
}

/** Maps a `messages` row onto the public `Message` shape. */
export function mapMessageRow(row: Record<string, unknown>): Message {
  const role = row.role as MessageRole;
  const content = String(row.content);
  const metadata = { ...((row.metadata as Record<string, unknown>) ?? {}) };
  // Single projection boundary: legacy rows are normalized to ordered parts
  // here so no downstream client needs a parts-less fallback.
  if (role === "assistant") {
    const stored = metadata.parts;
    if (!Array.isArray(stored) || stored.length === 0) {
      metadata.parts = legacyAssistantParts(String(row.id), content, metadata);
    }
    // The projection is now the single output track: legacy flattened fields
    // no longer cross the server read boundary.
    delete metadata.tools;
    delete metadata.reasoning;
  }
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    role,
    mode: row.mode as InteractionMode,
    platform: row.platform ? (row.platform as ClientPlatform) : undefined,
    content,
    metadata,
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------

export async function createSession(
  pool: Pool,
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

  const { rows } = await pool.query(
    `INSERT INTO sessions (id, mode, title, workspace_path, mastra_thread_id, opencode_session_id, model_tier)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [sessionId, input.mode, input.title, input.workspacePath ?? null, sessionId, null, input.modelTier],
  );
  return mapSessionRow(rows[0]);
}

export async function updateOpenCodeSessionId(
  pool: Pool,
  sessionId: string,
  opencodeSessionId: string,
): Promise<void> {
  await pool.query(
    `UPDATE sessions SET opencode_session_id = $2, updated_at = NOW() WHERE id = $1`,
    [sessionId, opencodeSessionId],
  );
}

export async function getSession(pool: Pool, sessionId: string): Promise<Session | null> {
  const { rows } = await pool.query(`SELECT * FROM sessions WHERE id = $1`, [sessionId]);
  return rows[0] ? mapSessionRow(rows[0]) : null;
}

export async function listSessions(
  pool: Pool,
  limit = 50,
  mode?: InteractionMode,
): Promise<Session[]> {
  if (mode) {
    const { rows } = await pool.query(
      `SELECT * FROM sessions WHERE mode = $1 ORDER BY updated_at DESC LIMIT $2`,
      [mode, limit],
    );
    return rows.map((row) => mapSessionRow(row));
  }
  const { rows } = await pool.query(
    `SELECT * FROM sessions ORDER BY updated_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((row) => mapSessionRow(row));
}

/**
 * Counts persisted rows for a session, optionally restricted to one role.
 * Used by the truncate route to resolve a client-side `deleteCount` into an
 * absolute cut without trusting the client's (possibly windowed) view.
 */
export async function countMessages(
  pool: Pool,
  sessionId: string,
  role?: MessageRole,
): Promise<number> {
  const { rows } = await pool.query<{ count: string }>(
    role
      ? `SELECT COUNT(*)::text AS count FROM messages WHERE session_id = $1 AND role = $2`
      : `SELECT COUNT(*)::text AS count FROM messages WHERE session_id = $1`,
    role ? [sessionId, role] : [sessionId],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function updateSessionMode(
  pool: Pool,
  sessionId: string,
  mode: InteractionMode,
  workspacePath?: string,
): Promise<Session | null> {
  const { rows } = await pool.query(
    `UPDATE sessions
     SET mode = $2,
         workspace_path = COALESCE($3, workspace_path),
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [sessionId, mode, workspacePath ?? null],
  );
  return rows[0] ? mapSessionRow(rows[0]) : null;
}

export async function renameSession(
  pool: Pool,
  sessionId: string,
  title: string,
): Promise<Session | null> {
  const { rows } = await pool.query(
    `UPDATE sessions
     SET title = $2,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [sessionId, title],
  );
  return rows[0] ? mapSessionRow(rows[0]) : null;
}

export async function updateSessionWorkspace(
  pool: Pool,
  sessionId: string,
  workspacePath: string,
): Promise<Session | null> {
  const { rows } = await pool.query(
    `UPDATE sessions
     SET workspace_path = $2,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [sessionId, workspacePath],
  );
  return rows[0] ? mapSessionRow(rows[0]) : null;
}

export async function deleteSession(pool: Pool, sessionId: string): Promise<boolean> {
  const { rowCount } = await pool.query(`DELETE FROM sessions WHERE id = $1`, [sessionId]);
  return (rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

export async function appendMessage(
  pool: Pool,
  input: {
    sessionId: string;
    role: MessageRole;
    mode: InteractionMode;
    platform?: ClientPlatform;
    content: string;
    metadata?: Record<string, unknown>;
  },
): Promise<Message> {
  const { rows } = await pool.query(
    `INSERT INTO messages (session_id, role, mode, platform, content, metadata)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
     RETURNING *`,
    [
      input.sessionId,
      input.role,
      input.mode,
      input.platform ?? null,
      input.content,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
  await pool.query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [input.sessionId]);
  return mapMessageRow(rows[0]);
}

export async function listMessages(
  pool: Pool,
  sessionId: string,
  limit = 100,
): Promise<Message[]> {
  const { rows } = await pool.query(
    `SELECT * FROM (
       SELECT * FROM messages
       WHERE session_id = $1
       ORDER BY created_at DESC
       LIMIT $2
     ) recent
     ORDER BY created_at ASC`,
    [sessionId, limit],
  );
  return rows.map((row) => mapMessageRow(row));
}

export async function truncateMessages(
  pool: Pool,
  sessionId: string,
  keepCount: number,
): Promise<number> {
  const safeKeep = Math.max(0, Math.floor(keepCount));
  const { rowCount } = await pool.query(
    `DELETE FROM messages
     WHERE id IN (
       SELECT id FROM messages
       WHERE session_id = $1
       ORDER BY created_at ASC, id ASC
       OFFSET $2
     )`,
    [sessionId, safeKeep],
  );
  await pool.query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [sessionId]);
  return rowCount ?? 0;
}
