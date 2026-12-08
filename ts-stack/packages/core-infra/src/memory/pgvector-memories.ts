import type { Pool, PoolClient } from "pg";
import type {
  ApprovalRequest,
  ApprovalRiskLevel,
  ApprovalStatus,
  ClientPlatform,
  EngineKind,
} from "@matrix-agent/shared-types";
import type { EmbeddingProvider } from "./embedding-provider.ts";
import { formatVectorLiteral } from "./pgvector-vector.ts";
import type { MemoryEntry, MemorySourceMode, UpsertMemoryInput } from "./pgvector-types.ts";

/** Maps a `memory_entries` row onto the public `MemoryEntry` shape. */
export function mapMemoryRow(row: Record<string, unknown>): MemoryEntry {
  return {
    id: String(row.id),
    sessionId: row.session_id ? String(row.session_id) : null,
    sourceMode: row.source_mode as MemorySourceMode,
    kind: row.kind as MemoryEntry["kind"],
    content: String(row.content),
    importance: Number(row.importance ?? 0.5),
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    similarity: row.similarity !== undefined ? Number(row.similarity) : undefined,
    createdAt: new Date(String(row.created_at)).toISOString(),
  };
}

/** Maps an `approval_requests` row onto the public `ApprovalRequest` shape. */
export function mapApprovalRow(row: Record<string, unknown>): ApprovalRequest {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    engine: row.engine as EngineKind,
    toolName: String(row.tool_name),
    riskLevel: row.risk_level as ApprovalRiskLevel,
    summary: String(row.summary),
    payload: (row.payload as Record<string, unknown>) ?? {},
    status: row.status as ApprovalStatus,
    decidedByPlatform: row.decided_by_platform ? (row.decided_by_platform as ClientPlatform) : null,
    reason: row.reason ? String(row.reason) : null,
    expiresAt: row.expires_at ? new Date(String(row.expires_at)).toISOString() : null,
    createdAt: new Date(String(row.created_at)).toISOString(),
    decidedAt: row.decided_at ? new Date(String(row.decided_at)).toISOString() : null,
  };
}

// ---------------------------------------------------------------------------
// Shared pgvector Memory
// ---------------------------------------------------------------------------

/**
 * Anything that can run SQL queries: a `Pool` or a transaction-scoped `PoolClient`.
 */
type Queryable = Pick<Pool, "query">;

export async function saveMemory(
  pool: Queryable,
  embedder: EmbeddingProvider,
  input: UpsertMemoryInput,
): Promise<MemoryEntry> {
  // Stored memory content is a passage → E5 "passage: " prefix.
  const embedding =
    input.embedding ?? (await embedder.embed(input.content, { input: "passage" })).vector;
  const vectorLiteral = formatVectorLiteral(embedding);
  const { rows } = await pool.query(
    `INSERT INTO memory_entries (session_id, source_mode, kind, content, embedding, importance, metadata)
     VALUES ($1, $2, $3, $4, $5::vector, $6, $7::jsonb)
     RETURNING *`,
    [
      input.sessionId ?? null,
      input.sourceMode,
      input.kind,
      input.content,
      vectorLiteral,
      input.importance ?? 0.5,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
  return mapMemoryRow(rows[0]);
}

/**
 * Reads the persistent Mastra Working Memory user profile stored in PostgreSQL.
 */
export async function getWorkingMemory(pool: Pool): Promise<string> {
  const { rows } = await pool.query<{ content: string }>(
    `SELECT content FROM memory_entries
     WHERE kind = 'preference' AND metadata->>'workingMemory' = 'true'
     ORDER BY created_at DESC
     LIMIT 1`,
  );
  return rows[0]?.content ?? "";
}

/**
 * Upserts the persistent Mastra Working Memory user profile (replaces previous profile snapshot).
 *
 * The embedding is computed BEFORE any rows are touched, and the delete+insert
 * pair runs inside a single transaction. If the embedding call fails or the
 * process dies mid-upsert, the previous profile snapshot is left intact.
 */
export async function upsertWorkingMemory(
  pool: Pool,
  embedder: EmbeddingProvider,
  profileMarkdown: string,
  sessionId?: string,
): Promise<MemoryEntry> {
  const cleaned = profileMarkdown.trim();
  // Compute the embedding first: a timeout/failure here must not have deleted
  // the existing profile yet.
  const embedding = (await embedder.embed(cleaned, { input: "passage" })).vector;

  const client: PoolClient = await pool.connect();
  try {
    await client.query("BEGIN");
    const entry = await saveMemory(client, embedder, {
      sessionId: sessionId ?? null,
      sourceMode: "chat",
      kind: "preference",
      content: cleaned,
      importance: 1.0,
      embedding,
      metadata: { workingMemory: true, updatedAt: new Date().toISOString() },
    });
    // Only after the new snapshot is safely inserted do we drop the old ones.
    await client.query(
      `DELETE FROM memory_entries
       WHERE kind = 'preference'
         AND metadata->>'workingMemory' = 'true'
         AND id <> $1`,
      [entry.id],
    );
    await client.query("COMMIT");
    return entry;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Connection already broken; nothing to roll back.
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Semantic recall across long-term memories using PostgreSQL pgvector cosine similarity.
 */
export async function semanticRecall(
  pool: Pool,
  embedder: EmbeddingProvider,
  query: string,
  options?: { limit?: number; minSimilarity?: number },
): Promise<MemoryEntry[]> {
  const limit = options?.limit ?? 6;
  const minSimilarity = options?.minSimilarity ?? 0.12;
  // Retrieval query → E5 "query: " prefix (stored memories use "passage: ").
  const { vector } = await embedder.embed(query, { input: "query" });
  const vectorLiteral = formatVectorLiteral(vector);

  const { rows } = await pool.query(
    `SELECT *, 1 - (embedding::halfvec(2304) <=> $1::halfvec(2304)) AS similarity
     FROM memory_entries
     WHERE embedding IS NOT NULL
       AND COALESCE(metadata->>'workingMemory', 'false') <> 'true'
       AND 1 - (embedding::halfvec(2304) <=> $1::halfvec(2304)) >= $2
     ORDER BY (1 - (embedding::halfvec(2304) <=> $1::halfvec(2304))) * (0.7 + 0.3 * importance) DESC
     LIMIT $3`,
    [vectorLiteral, minSimilarity, limit],
  );
  return rows.map((row) => mapMemoryRow(row));
}

export async function searchMemoriesByVector(
  pool: Pool,
  queryEmbedding: number[],
  options?: { limit?: number; sourceModes?: MemorySourceMode[]; minSimilarity?: number },
): Promise<MemoryEntry[]> {
  const limit = options?.limit ?? 8;
  const minSimilarity = options?.minSimilarity ?? 0.35;
  const vectorLiteral = formatVectorLiteral(queryEmbedding);

  const hasFilter = options?.sourceModes && options.sourceModes.length > 0;
  const query = hasFilter
    ? `SELECT *, 1 - (embedding::halfvec(2304) <=> $1::halfvec(2304)) AS similarity
       FROM memory_entries
       WHERE embedding IS NOT NULL
         AND source_mode = ANY($2::text[])
         AND 1 - (embedding::halfvec(2304) <=> $1::halfvec(2304)) >= $3
       ORDER BY embedding::halfvec(2304) <=> $1::halfvec(2304) ASC
       LIMIT $4`
    : `SELECT *, 1 - (embedding::halfvec(2304) <=> $1::halfvec(2304)) AS similarity
       FROM memory_entries
       WHERE embedding IS NOT NULL
         AND 1 - (embedding::halfvec(2304) <=> $1::halfvec(2304)) >= $2
       ORDER BY embedding::halfvec(2304) <=> $1::halfvec(2304) ASC
       LIMIT $3`;

  const params = hasFilter
    ? [vectorLiteral, options.sourceModes, minSimilarity, limit]
    : [vectorLiteral, minSimilarity, limit];

  const { rows } = await pool.query(query, params);
  return rows.map((row) => mapMemoryRow(row));
}

export async function listRecentMemories(
  pool: Pool,
  options?: {
    sessionId?: string;
    sourceMode?: MemorySourceMode;
    limit?: number;
  },
): Promise<MemoryEntry[]> {
  const limit = options?.limit ?? 12;
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (options?.sessionId) {
    params.push(options.sessionId);
    conditions.push(`session_id = $${params.length}`);
  }
  if (options?.sourceMode) {
    params.push(options.sourceMode);
    conditions.push(`source_mode = $${params.length}`);
  }

  params.push(limit);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT * FROM memory_entries ${whereClause} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map((row) => mapMemoryRow(row));
}

// ---------------------------------------------------------------------------
// Approval Requests
// ---------------------------------------------------------------------------

export async function createApprovalRequest(
  pool: Pool,
  input: {
    sessionId: string;
    engine: EngineKind;
    toolName: string;
    riskLevel: ApprovalRiskLevel;
    summary: string;
    payload: Record<string, unknown>;
    expiresAt?: Date | null;
  },
): Promise<ApprovalRequest> {
  const { rows } = await pool.query(
    `INSERT INTO approval_requests (session_id, engine, tool_name, risk_level, summary, payload, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING *`,
    [
      input.sessionId,
      input.engine,
      input.toolName,
      input.riskLevel,
      input.summary,
      JSON.stringify(input.payload),
      input.expiresAt ? input.expiresAt.toISOString() : null,
    ],
  );
  return mapApprovalRow(rows[0]);
}

export async function resolveApprovalRequest(
  pool: Pool,
  input: {
    id: string;
    status: Exclude<ApprovalStatus, "pending">;
    decidedByPlatform?: ClientPlatform | null;
    reason?: string | null;
  },
): Promise<ApprovalRequest | null> {
  const { rows } = await pool.query(
    `UPDATE approval_requests
     SET status = $2,
         decided_by_platform = $3,
         reason = $4,
         decided_at = NOW()
     WHERE id = $1 AND status = 'pending'
     RETURNING *`,
    [input.id, input.status, input.decidedByPlatform ?? null, input.reason ?? null],
  );
  return rows[0] ? mapApprovalRow(rows[0]) : null;
}

/**
 * Marks requests that expired while the server was offline as expired, so a
 * restart cannot resurrect stale approval cards on every connected client.
 */
export async function expireStaleApprovals(pool: Pool): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE approval_requests
     SET status = 'expired',
         reason = COALESCE(reason, 'Expired before the server restarted'),
         decided_at = NOW()
     WHERE status = 'pending'
       AND expires_at IS NOT NULL
       AND expires_at < NOW()`,
  );
  return rowCount ?? 0;
}

export async function listPendingApprovals(pool: Pool): Promise<ApprovalRequest[]> {
  const { rows } = await pool.query(
    `SELECT * FROM approval_requests
     WHERE status = 'pending'
       AND (expires_at IS NULL OR expires_at > NOW())
     ORDER BY created_at ASC`,
  );
  return rows.map((row) => mapApprovalRow(row));
}
