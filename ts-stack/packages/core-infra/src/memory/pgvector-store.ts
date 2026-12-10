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
import { EmbeddingProvider } from "./embedding-provider.ts";
import type {
  RagDocument,
  RagChunkInput,
  RagChunkWithEmbedding,
  RagSearchResult,
  RagStats,
} from "./pgvector-types.ts";
import {
  appendMessage as appendMessageRow,
  countMessages as countMessageRows,
  createSession as createSessionRow,
  deleteSession as deleteSessionRow,
  getSession as getSessionRow,
  listMessages as listMessageRows,
  listSessions as listSessionRows,
  renameSession as renameSessionRow,
  truncateMessages as truncateMessageRows,
  updateOpenCodeSessionId as updateOpenCodeSessionIdRow,
  updateSessionMode as updateSessionModeRow,
  updateSessionWorkspace as updateSessionWorkspaceRow,
} from "./pgvector-sessions.ts";
import {
  createApprovalRequest as createApprovalRequestRow,
  expireStaleApprovals as expireStaleApprovalRows,
  listPendingApprovals as listPendingApprovalRows,
  resolveApprovalRequest as resolveApprovalRequestRow,
} from "./pgvector-approvals.ts";
import {
  clearRagCorpus as clearRagCorpusRows,
  deleteRagChunk as deleteRagChunkRow,
  deleteRagDocument as deleteRagDocumentRow,
  ensureRagSchema as ensureRagSchemaRows,
  getRagDocumentBySource as getRagDocumentBySourceRow,
  getRagStats as getRagStatsRows,
  listRagChunksWithEmbeddings as listRagChunksWithEmbeddingsRows,
  listRagDocuments as listRagDocumentRows,
  queryRagChunksByVector as queryRagChunksByVectorRows,
  reindexAllEmbeddings as reindexAllEmbeddingRows,
  searchRagChunks as searchRagChunkRows,
  updateRagChunk as updateRagChunkRow,
  upsertRagDocument as upsertRagDocumentRow,
} from "./pgvector-rag.ts";
import {
  ensurePushSchema as ensurePushSchemaRows,
  listPushDevices as listPushDeviceRows,
  upsertPushDevice as upsertPushDeviceRow,
  type PushDevice,
  type UpsertPushDeviceInput,
} from "./pgvector-push.ts";

// Public types stay importable from this module (and from the package root).
export * from "./pgvector-types.ts";
export type { PushDevice, UpsertPushDeviceInput } from "./pgvector-push.ts";

/**
 * PostgreSQL-backed persistence for Matrix sessions, messages, approval
 * requests, RAG documents, and APNs push devices.
 *
 * Long-term memory, workflow snapshots, evals, and telemetry are owned by
 * `@mastra/pg` `PostgresStore` via `MatrixMemoryEngine` — they intentionally
 * have no mirror in this class.
 *
 * This class is the stable public facade; the SQL-heavy implementation lives
 * in sibling modules (`pgvector-sessions.ts`, `pgvector-approvals.ts`,
 * `pgvector-rag.ts`) and every method here is a thin delegating wrapper
 * around them.
 */
export class PgVectorStore {
  private readonly pool: Pool;
  public readonly embedder: EmbeddingProvider;
  private ragSchemaReady = false;
  private pushSchemaReady = false;

  constructor(databaseUrl: string, embedder = new EmbeddingProvider(), pool?: Pool) {
    this.embedder = embedder;
    this.pool =
      pool ??
      new Pool({
        connectionString: databaseUrl,
        max: 10,
        idleTimeoutMillis: 30_000,
      });
    if (typeof this.pool.on === "function") {
      this.pool.on("error", (err) => {
        console.error("[pgvector] idle pool client error:", err);
      });
    }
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
    return createSessionRow(this.pool, input);
  }

  async updateOpenCodeSessionId(sessionId: string, opencodeSessionId: string): Promise<void> {
    await updateOpenCodeSessionIdRow(this.pool, sessionId, opencodeSessionId);
  }

  async getSession(sessionId: string): Promise<Session | null> {
    return getSessionRow(this.pool, sessionId);
  }

  async listSessions(limit = 50, mode?: InteractionMode): Promise<Session[]> {
    return listSessionRows(this.pool, limit, mode);
  }

  async countMessages(sessionId: string, role?: MessageRole): Promise<number> {
    return countMessageRows(this.pool, sessionId, role);
  }

  async updateSessionMode(
    sessionId: string,
    mode: InteractionMode,
    workspacePath?: string,
  ): Promise<Session | null> {
    return updateSessionModeRow(this.pool, sessionId, mode, workspacePath);
  }

  async renameSession(sessionId: string, title: string): Promise<Session | null> {
    return renameSessionRow(this.pool, sessionId, title);
  }

  async updateSessionWorkspace(sessionId: string, workspacePath: string): Promise<Session | null> {
    return updateSessionWorkspaceRow(this.pool, sessionId, workspacePath);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return deleteSessionRow(this.pool, sessionId);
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
    return appendMessageRow(this.pool, input);
  }

  async listMessages(sessionId: string, limit = 100): Promise<Message[]> {
    return listMessageRows(this.pool, sessionId, limit);
  }

  async truncateMessages(sessionId: string, keepCount: number): Promise<number> {
    return truncateMessageRows(this.pool, sessionId, keepCount);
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
    return createApprovalRequestRow(this.pool, input);
  }

  async resolveApprovalRequest(input: {
    id: string;
    status: Exclude<ApprovalStatus, "pending">;
    decidedByPlatform?: ClientPlatform | null;
    reason?: string | null;
  }): Promise<ApprovalRequest | null> {
    return resolveApprovalRequestRow(this.pool, input);
  }

  /**
   * Marks requests that expired while the server was offline as expired, so a
   * restart cannot resurrect stale approval cards on every connected client.
   */
  async expireStaleApprovals(): Promise<number> {
    return expireStaleApprovalRows(this.pool);
  }

  async listPendingApprovals(): Promise<ApprovalRequest[]> {
    return listPendingApprovalRows(this.pool);
  }

  // ---------------------------------------------------------------------------
  // APNs Push Devices
  // ---------------------------------------------------------------------------

  async ensurePushSchema(): Promise<void> {
    if (this.pushSchemaReady) return;
    await ensurePushSchemaRows(this.pool);
    this.pushSchemaReady = true;
  }

  async upsertPushDevice(input: UpsertPushDeviceInput): Promise<PushDevice> {
    await this.ensurePushSchema();
    return upsertPushDeviceRow(this.pool, input);
  }

  async listPushDevices(): Promise<PushDevice[]> {
    await this.ensurePushSchema();
    return listPushDeviceRows(this.pool);
  }

  // ---------------------------------------------------------------------------
  // RAG Knowledge Base (pgvector document chunks)
  // ---------------------------------------------------------------------------

  async ensureRagSchema(): Promise<void> {
    if (this.ragSchemaReady) return;
    await ensureRagSchemaRows(this.pool);
    this.ragSchemaReady = true;
  }

  async getRagDocumentBySource(source: string): Promise<RagDocument | null> {
    await this.ensureRagSchema();
    return getRagDocumentBySourceRow(this.pool, source);
  }

  async upsertRagDocument(input: {
    source: string;
    title: string;
    docType: string;
    contentHash: string;
    metadata?: Record<string, unknown>;
    chunks: RagChunkInput[];
    skipChunkVectors?: boolean;
    chunkCount?: number;
  }): Promise<RagDocument> {
    await this.ensureRagSchema();
    return upsertRagDocumentRow(this.pool, this.embedder, input);
  }

  /**
   * Re-embeds all existing `rag_chunks` using the active EmbeddingProvider
   * (e.g. upgrading from local feature-hash vectors to neural `mlx-community/embeddinggemma-2-8bit`).
   * Long-term memory embeddings are owned by `@mastra/memory` + `@mastra/pg`.
   * Throws (and writes nothing) if a neural endpoint is configured but currently
   * unreachable, so a transient outage can never overwrite the index with
   * feature-hash vectors from a different vector space.
   */
  async reindexAllEmbeddings(): Promise<{
    provider: string;
    model: string;
    ragChunksUpdated: number;
  }> {
    await this.ensureRagSchema();
    return reindexAllEmbeddingRows(this.pool, this.embedder);
  }

  async searchRagChunks(options: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
  }): Promise<RagSearchResult[]> {
    await this.ensureRagSchema();
    return searchRagChunkRows(this.pool, this.embedder, options);
  }

  async listRagDocuments(limit = 100): Promise<RagDocument[]> {
    await this.ensureRagSchema();
    return listRagDocumentRows(this.pool, limit);
  }

  async deleteRagDocument(idOrSource: string): Promise<boolean> {
    await this.ensureRagSchema();
    return deleteRagDocumentRow(this.pool, idOrSource);
  }

  async getRagStats(): Promise<RagStats> {
    await this.ensureRagSchema();
    return getRagStatsRows(this.pool);
  }

  async queryRagChunksByVector(options: {
    queryVector: number[];
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
    filter?: Record<string, unknown>;
    includeVector?: boolean;
  }): Promise<Array<RagSearchResult & { embedding?: number[] }>> {
    await this.ensureRagSchema();
    return queryRagChunksByVectorRows(this.pool, options);
  }

  async listRagChunksWithEmbeddings(options?: {
    sourcePrefix?: string;
    limit?: number;
  }): Promise<RagChunkWithEmbedding[]> {
    await this.ensureRagSchema();
    return listRagChunksWithEmbeddingsRows(this.pool, options);
  }

  async updateRagChunk(
    chunkId: string,
    update: { vector?: number[]; metadata?: Record<string, unknown> },
  ): Promise<boolean> {
    await this.ensureRagSchema();
    return updateRagChunkRow(this.pool, chunkId, update);
  }

  async deleteRagChunk(chunkId: string): Promise<boolean> {
    await this.ensureRagSchema();
    return deleteRagChunkRow(this.pool, chunkId);
  }

  async clearRagCorpus(): Promise<void> {
    await this.ensureRagSchema();
    return clearRagCorpusRows(this.pool);
  }
}
