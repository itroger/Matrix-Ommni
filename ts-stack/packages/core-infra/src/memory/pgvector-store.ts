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
import { computeLocalEmbedding } from "./local-embedder.ts";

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

export interface RagDocument {
  id: string;
  source: string;
  title: string;
  docType: string;
  contentHash: string;
  chunkCount: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RagChunkInput {
  chunkIndex: number;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface RagSearchResult {
  chunkId: string;
  documentId: string;
  source: string;
  title: string;
  docType: string;
  chunkIndex: number;
  content: string;
  similarity: number;
  metadata: Record<string, unknown>;
}

export interface RagStats {
  documentCount: number;
  chunkCount: number;
}

function formatVectorLiteral(embedding: number[]): string {
  return `[${embedding.map((n) => (Number.isFinite(n) ? n.toFixed(6) : "0")).join(",")}]`;
}

export class PgVectorStore {
  private readonly pool: Pool;
  private ragSchemaReady = false;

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
    const embedding = input.embedding ?? computeLocalEmbedding(input.content);
    const vectorLiteral = formatVectorLiteral(embedding);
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

  /**
   * Reads the persistent Mastra Working Memory user profile stored in PostgreSQL.
   */
  async getWorkingMemory(): Promise<string> {
    const { rows } = await this.pool.query<{ content: string }>(
      `SELECT content FROM memory_entries
       WHERE kind = 'preference' AND metadata->>'workingMemory' = 'true'
       ORDER BY created_at DESC
       LIMIT 1`,
    );
    return rows[0]?.content ?? "";
  }

  /**
   * Upserts the persistent Mastra Working Memory user profile (replaces previous profile snapshot).
   */
  async upsertWorkingMemory(profileMarkdown: string, sessionId?: string): Promise<MemoryEntry> {
    const cleaned = profileMarkdown.trim();
    await this.pool.query(
      `DELETE FROM memory_entries WHERE kind = 'preference' AND metadata->>'workingMemory' = 'true'`,
    );
    return this.saveMemory({
      sessionId: sessionId ?? null,
      sourceMode: "chat",
      kind: "preference",
      content: cleaned,
      importance: 1.0,
      metadata: { workingMemory: true, updatedAt: new Date().toISOString() },
    });
  }

  /**
   * Semantic recall across long-term memories using PostgreSQL pgvector cosine similarity.
   */
  async semanticRecall(
    query: string,
    options?: { limit?: number; minSimilarity?: number },
  ): Promise<MemoryEntry[]> {
    const limit = options?.limit ?? 6;
    const minSimilarity = options?.minSimilarity ?? 0.12;
    const vectorLiteral = formatVectorLiteral(computeLocalEmbedding(query));

    const { rows } = await this.pool.query(
      `SELECT *, 1 - (embedding <=> $1::vector) AS similarity
       FROM memory_entries
       WHERE embedding IS NOT NULL
         AND COALESCE(metadata->>'workingMemory', 'false') <> 'true'
         AND 1 - (embedding <=> $1::vector) >= $2
       ORDER BY (1 - (embedding <=> $1::vector)) * (0.7 + 0.3 * importance) DESC
       LIMIT $3`,
      [vectorLiteral, minSimilarity, limit],
    );
    return rows.map((row) => this.mapMemory(row));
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
  // RAG Knowledge Base (pgvector document chunks)
  // ---------------------------------------------------------------------------

  async ensureRagSchema(): Promise<void> {
    if (this.ragSchemaReady) return;
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS rag_documents (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        source TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        doc_type TEXT NOT NULL DEFAULT 'text',
        content_hash TEXT NOT NULL,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS rag_chunks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        document_id UUID NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
        chunk_index INTEGER NOT NULL,
        content TEXT NOT NULL,
        embedding vector(1536) NOT NULL,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await this.pool.query(`
      CREATE INDEX IF NOT EXISTS idx_rag_chunks_document_id ON rag_chunks (document_id);
    `);
    this.ragSchemaReady = true;
  }

  async getRagDocumentBySource(source: string): Promise<RagDocument | null> {
    await this.ensureRagSchema();
    const { rows } = await this.pool.query(
      `SELECT * FROM rag_documents WHERE source = $1 LIMIT 1`,
      [source],
    );
    return rows[0] ? this.mapRagDocument(rows[0]) : null;
  }

  async upsertRagDocument(input: {
    source: string;
    title: string;
    docType: string;
    contentHash: string;
    metadata?: Record<string, unknown>;
    chunks: RagChunkInput[];
  }): Promise<RagDocument> {
    await this.ensureRagSchema();
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const { rows } = await client.query(
        `INSERT INTO rag_documents (source, title, doc_type, content_hash, chunk_count, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         ON CONFLICT (source) DO UPDATE
           SET title = EXCLUDED.title,
               doc_type = EXCLUDED.doc_type,
               content_hash = EXCLUDED.content_hash,
               chunk_count = EXCLUDED.chunk_count,
               metadata = EXCLUDED.metadata,
               updated_at = NOW()
         RETURNING *`,
        [
          input.source,
          input.title,
          input.docType,
          input.contentHash,
          input.chunks.length,
          JSON.stringify(input.metadata ?? {}),
        ],
      );
      const doc = this.mapRagDocument(rows[0]);

      await client.query(`DELETE FROM rag_chunks WHERE document_id = $1`, [doc.id]);

      for (const chunk of input.chunks) {
        const embeddingLiteral = formatVectorLiteral(computeLocalEmbedding(chunk.content));
        await client.query(
          `INSERT INTO rag_chunks (document_id, chunk_index, content, embedding, metadata)
           VALUES ($1, $2, $3, $4::vector, $5::jsonb)`,
          [
            doc.id,
            chunk.chunkIndex,
            chunk.content,
            embeddingLiteral,
            JSON.stringify(chunk.metadata ?? {}),
          ],
        );
      }

      await client.query("COMMIT");
      return doc;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async searchRagChunks(options: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
  }): Promise<RagSearchResult[]> {
    await this.ensureRagSchema();
    const query = options.query.trim();
    if (!query) return [];

    const topK = Math.min(Math.max(options.topK ?? 6, 1), 30);
    const minSimilarity = options.minSimilarity ?? 0.08;
    const vectorLiteral = formatVectorLiteral(computeLocalEmbedding(query));

    // Extract up to 6 meaningful keywords for hybrid lexical boost alongside pgvector cosine similarity
    const keywords = Array.from(
      new Set(
        query
          .toLowerCase()
          .split(/[\s,，。！？、;；:：()（）[\]【】/\\]+/)
          .filter((token) => token.length >= 2),
      ),
    ).slice(0, 6);

    const params: unknown[] = [vectorLiteral];
    const conditions: string[] = [];

    if (options.sourcePrefix) {
      params.push(`${options.sourcePrefix}%`);
      conditions.push(`d.source LIKE $${params.length}`);
    }

    const candidateLimit = Math.max(topK * 4, 24);
    params.push(candidateLimit);

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const { rows } = await this.pool.query(
      `SELECT
         c.id AS chunk_id,
         c.document_id,
         d.source,
         d.title,
         d.doc_type,
         c.chunk_index,
         c.content,
         c.metadata,
         (1 - (c.embedding <=> $1::vector)) AS cosine_similarity
       FROM rag_chunks c
       JOIN rag_documents d ON d.id = c.document_id
       ${whereClause}
       ORDER BY c.embedding <=> $1::vector ASC
       LIMIT $${params.length}`,
      params,
    );

    const scored = rows.map((row) => {
      const baseSim = Number(row.cosine_similarity ?? 0);
      const haystack = `${String(row.title)} ${String(row.source)} ${String(row.content)}`.toLowerCase();
      let lexicalHits = 0;
      for (const kw of keywords) {
        if (haystack.includes(kw)) lexicalHits += 1;
      }
      const lexicalBoost = keywords.length > 0 ? (lexicalHits / keywords.length) * 0.25 : 0;
      const finalScore = Math.min(1, baseSim + lexicalBoost);

      return {
        chunkId: String(row.chunk_id),
        documentId: String(row.document_id),
        source: String(row.source),
        title: String(row.title),
        docType: String(row.doc_type),
        chunkIndex: Number(row.chunk_index),
        content: String(row.content),
        similarity: Number(finalScore.toFixed(4)),
        metadata: (row.metadata as Record<string, unknown>) ?? {},
      } satisfies RagSearchResult;
    });

    return scored
      .filter((item) => item.similarity >= minSimilarity)
      .sort((a, b) => b.similarity - a.similarity)
      .slice(0, topK);
  }

  async listRagDocuments(limit = 100): Promise<RagDocument[]> {
    await this.ensureRagSchema();
    const { rows } = await this.pool.query(
      `SELECT * FROM rag_documents ORDER BY updated_at DESC LIMIT $1`,
      [limit],
    );
    return rows.map((row) => this.mapRagDocument(row));
  }

  async deleteRagDocument(idOrSource: string): Promise<boolean> {
    await this.ensureRagSchema();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSource);
    const { rowCount } = isUuid
      ? await this.pool.query(`DELETE FROM rag_documents WHERE id = $1`, [idOrSource])
      : await this.pool.query(`DELETE FROM rag_documents WHERE source = $1`, [idOrSource]);
    return (rowCount ?? 0) > 0;
  }

  async getRagStats(): Promise<RagStats> {
    await this.ensureRagSchema();
    const { rows } = await this.pool.query<{ doc_count: string; chunk_count: string }>(`
      SELECT
        (SELECT COUNT(*)::text FROM rag_documents) AS doc_count,
        (SELECT COUNT(*)::text FROM rag_chunks) AS chunk_count
    `);
    return {
      documentCount: Number(rows[0]?.doc_count ?? 0),
      chunkCount: Number(rows[0]?.chunk_count ?? 0),
    };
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

  private mapRagDocument(row: Record<string, unknown>): RagDocument {
    return {
      id: String(row.id),
      source: String(row.source),
      title: String(row.title),
      docType: String(row.doc_type),
      contentHash: String(row.content_hash),
      chunkCount: Number(row.chunk_count ?? 0),
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString(),
    };
  }
}
