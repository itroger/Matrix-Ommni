import { Pool } from "pg";
import type {
  ApprovalRequest,
  ApprovalRiskLevel,
  ApprovalStatus,
  ClientPlatform,
  EngineKind,
  InteractionMode,
  Message,
  MessageRole,
  ModelTier,
  Session,
} from "@matrix-agent/shared-types";

export type MemorySourceMode = "chat" | "code" | "system";
export type MemoryKind = "fact" | "preference" | "decision" | "code_context" | "summary";

export interface MemoryEntry {
  id: string;
  sessionId: string | null;
  sourceMode: MemorySourceMode;
  kind: MemoryKind;
  content: string;
  importance: number;
  metadata: Record<string, unknown>;
  similarity?: number;
  createdAt: string;
}

export interface UpsertMemoryInput {
  sessionId?: string | null;
  sourceMode: MemorySourceMode;
  kind: MemoryKind;
  content: string;
  embedding?: number[] | null;
  importance?: number;
  metadata?: Record<string, unknown>;
}

function formatVectorLiteral(embedding: number[]): string {
  return `[${embedding.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}

export class PgVectorStore {
  private readonly pool: Pool;

  constructor(databaseUrl: string) {
    this.pool = new Pool({
      connectionString: databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
    });
  }

  async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.pool.query("SELECT 1");
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  // ---------------------------------------------------------------------------
  // Sessions
  // ---------------------------------------------------------------------------

  async createSession(input: {
    mode: InteractionMode;
    title: string;
    workspacePath?: string | null;
    modelTier: ModelTier;
  }): Promise<Session> {
    const mastraThreadId = `mastra-${crypto.randomUUID()}`;

    const { rows } = await this.pool.query(
      `INSERT INTO sessions (mode, title, workspace_path, mastra_thread_id, opencode_session_id, model_tier)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [input.mode, input.title, input.workspacePath ?? null, mastraThreadId, null, input.modelTier],
    );
    return this.mapSession(rows[0]);
  }

  async updateOpenCodeSessionId(sessionId: string, opencodeSessionId: string): Promise<void> {
    await this.pool.query(
      `UPDATE sessions SET opencode_session_id = $2, updated_at = NOW() WHERE id = $1`,
      [sessionId, opencodeSessionId],
    );
  }

  async getSession(sessionId: string): Promise<Session | null> {
    const { rows } = await this.pool.query(`SELECT * FROM sessions WHERE id = $1`, [sessionId]);
    return rows[0] ? this.mapSession(rows[0]) : null;
  }

  async listSessions(limit = 50, mode?: InteractionMode): Promise<Session[]> {
    if (mode) {
      const { rows } = await this.pool.query(
        `SELECT * FROM sessions WHERE mode = $1 ORDER BY updated_at DESC LIMIT $2`,
        [mode, limit],
      );
      return rows.map((row) => this.mapSession(row));
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM sessions ORDER BY updated_at DESC LIMIT $1`,
      [limit],
    );
    return rows.map((row) => this.mapSession(row));
  }

  async countMessages(sessionId: string): Promise<number> {
    const { rows } = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM messages WHERE session_id = $1`,
      [sessionId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async updateSessionMode(
    sessionId: string,
    mode: InteractionMode,
    workspacePath?: string,
  ): Promise<Session | null> {
    const { rows } = await this.pool.query(
      `UPDATE sessions
       SET mode = $2,
           workspace_path = COALESCE($3, workspace_path),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [sessionId, mode, workspacePath ?? null],
    );
    return rows[0] ? this.mapSession(rows[0]) : null;
  }

  async renameSession(sessionId: string, title: string): Promise<Session | null> {
    const { rows } = await this.pool.query(
      `UPDATE sessions
       SET title = $2,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [sessionId, title],
    );
    return rows[0] ? this.mapSession(rows[0]) : null;
  }

  async updateSessionWorkspace(sessionId: string, workspacePath: string): Promise<Session | null> {
    const { rows } = await this.pool.query(
      `UPDATE sessions
       SET workspace_path = $2,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [sessionId, workspacePath],
    );
    return rows[0] ? this.mapSession(rows[0]) : null;
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(`DELETE FROM sessions WHERE id = $1`, [sessionId]);
    return (rowCount ?? 0) > 0;
  }

  // ---------------------------------------------------------------------------
  // Messages
  // ---------------------------------------------------------------------------

  async appendMessage(input: {
    sessionId: string;
    role: MessageRole;
    mode: InteractionMode;
    platform?: ClientPlatform;
    content: string;
    metadata?: Record<string, unknown>;
  }): Promise<Message> {
    const { rows } = await this.pool.query(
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
    await this.pool.query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [input.sessionId]);
    return this.mapMessage(rows[0]);
  }

  async listMessages(sessionId: string, limit = 100): Promise<Message[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM (
         SELECT * FROM messages
         WHERE session_id = $1
         ORDER BY created_at DESC
         LIMIT $2
       ) recent
       ORDER BY created_at ASC`,
      [sessionId, limit],
    );
    return rows.map((row) => this.mapMessage(row));
  }

  async truncateMessages(sessionId: string, keepCount: number): Promise<number> {
    const safeKeep = Math.max(0, Math.floor(keepCount));
    const { rowCount } = await this.pool.query(
      `DELETE FROM messages
       WHERE id IN (
         SELECT id FROM messages
         WHERE session_id = $1
         ORDER BY created_at ASC, id ASC
         OFFSET $2
       )`,
      [sessionId, safeKeep],
    );
    await this.pool.query(`UPDATE sessions SET updated_at = NOW() WHERE id = $1`, [sessionId]);
    return rowCount ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Shared pgvector Memory
  // ---------------------------------------------------------------------------

  async saveMemory(input: UpsertMemoryInput): Promise<MemoryEntry> {
    const vectorLiteral = input.embedding ? formatVectorLiteral(input.embedding) : null;
    const { rows } = await this.pool.query(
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
    return this.mapMemory(rows[0]);
  }

  async searchMemoriesByVector(
    queryEmbedding: number[],
    options?: { limit?: number; sourceModes?: MemorySourceMode[]; minSimilarity?: number },
  ): Promise<MemoryEntry[]> {
    const limit = options?.limit ?? 8;
    const minSimilarity = options?.minSimilarity ?? 0.35;
    const vectorLiteral = formatVectorLiteral(queryEmbedding);

    const hasFilter = options?.sourceModes && options.sourceModes.length > 0;
    const query = hasFilter
      ? `SELECT *, 1 - (embedding <=> $1::vector) AS similarity
         FROM memory_entries
         WHERE embedding IS NOT NULL
           AND source_mode = ANY($2::text[])
           AND 1 - (embedding <=> $1::vector) >= $3
         ORDER BY embedding <=> $1::vector ASC
         LIMIT $4`
      : `SELECT *, 1 - (embedding <=> $1::vector) AS similarity
         FROM memory_entries
         WHERE embedding IS NOT NULL
           AND 1 - (embedding <=> $1::vector) >= $2
         ORDER BY embedding <=> $1::vector ASC
         LIMIT $3`;

    const params = hasFilter
      ? [vectorLiteral, options.sourceModes, minSimilarity, limit]
      : [vectorLiteral, minSimilarity, limit];

    const { rows } = await this.pool.query(query, params);
    return rows.map((row) => this.mapMemory(row));
  }

  async listRecentMemories(options?: {
    sessionId?: string;
    sourceMode?: MemorySourceMode;
    limit?: number;
  }): Promise<MemoryEntry[]> {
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
    const { rows } = await this.pool.query(
      `SELECT * FROM memory_entries ${whereClause} ORDER BY created_at DESC LIMIT $${params.length}`,
      params,
    );
    return rows.map((row) => this.mapMemory(row));
  }

  // ---------------------------------------------------------------------------
  // Approval Requests
  // ---------------------------------------------------------------------------

  async createApprovalRequest(input: {
    sessionId: string;
    engine: EngineKind;
    toolName: string;
    riskLevel: ApprovalRiskLevel;
    summary: string;
    payload: Record<string, unknown>;
    expiresAt?: Date | null;
  }): Promise<ApprovalRequest> {
    const { rows } = await this.pool.query(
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
    return this.mapApproval(rows[0]);
  }

  async resolveApprovalRequest(input: {
    id: string;
    status: Exclude<ApprovalStatus, "pending">;
    decidedByPlatform?: ClientPlatform | null;
    reason?: string | null;
  }): Promise<ApprovalRequest | null> {
    const { rows } = await this.pool.query(
      `UPDATE approval_requests
       SET status = $2,
           decided_by_platform = $3,
           reason = $4,
           decided_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [input.id, input.status, input.decidedByPlatform ?? null, input.reason ?? null],
    );
    return rows[0] ? this.mapApproval(rows[0]) : null;
  }

  async listPendingApprovals(): Promise<ApprovalRequest[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM approval_requests WHERE status = 'pending' ORDER BY created_at ASC`,
    );
    return rows.map((row) => this.mapApproval(row));
  }

  // ---------------------------------------------------------------------------
  // Row Mappers
  // ---------------------------------------------------------------------------

  private mapSession(row: Record<string, unknown>): Session {
    return {
      id: String(row.id),
      mode: row.mode as InteractionMode,
      title: String(row.title),
      workspacePath: row.workspace_path ? String(row.workspace_path) : null,
      mastraThreadId: row.mastra_thread_id ? String(row.mastra_thread_id) : null,
      opencodeSessionId: row.opencode_session_id ? String(row.opencode_session_id) : null,
      modelTier: row.model_tier as ModelTier,
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }

  private mapMessage(row: Record<string, unknown>): Message {
    return {
      id: String(row.id),
      sessionId: String(row.session_id),
      role: row.role as MessageRole,
      mode: row.mode as InteractionMode,
      platform: row.platform ? (row.platform as ClientPlatform) : undefined,
      content: String(row.content),
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  private mapMemory(row: Record<string, unknown>): MemoryEntry {
    return {
      id: String(row.id),
      sessionId: row.session_id ? String(row.session_id) : null,
      sourceMode: row.source_mode as MemorySourceMode,
      kind: row.kind as MemoryKind,
      content: String(row.content),
      importance: Number(row.importance ?? 0.5),
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      similarity: row.similarity !== undefined ? Number(row.similarity) : undefined,
      createdAt: new Date(String(row.created_at)).toISOString(),
    };
  }

  private mapApproval(row: Record<string, unknown>): ApprovalRequest {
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
}
