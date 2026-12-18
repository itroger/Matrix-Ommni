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
import { sql } from "drizzle-orm";
import { Pool } from "pg";
import { EmbeddingProvider } from "../embedding/embedding-provider.ts";
import {
  createApprovalRequest as createApprovalRequestRow,
  expireStaleApprovals as expireStaleApprovalRows,
  listPendingApprovals as listPendingApprovalRows,
  resolveApprovalRequest as resolveApprovalRequestRow,
} from "./approvals.ts";
import { createDb, type MatrixDb } from "./client.ts";
import {
  appendMessage as appendMessageRow,
  countMessages as countMessageRows,
  deleteMessagesByIds as deleteMessagesByIdsRows,
  findMessageByClientRequestId as findMessageByClientRequestIdRow,
  hasAssistantMessageForTurn as hasAssistantMessageForTurnRow,
  listMessages as listMessageRows,
  listPendingTurnMessages as listPendingTurnMessageRows,
  truncateMessages as truncateMessageRows,
  updateMessageMetadata as updateMessageMetadataRow,
} from "./messages.ts";
import { migrateMatrixDatabase } from "./migrate.ts";
import {
  listPushDevices as listPushDeviceRows,
  type PushDevice,
  type UpsertPushDeviceInput,
  upsertPushDevice as upsertPushDeviceRow,
} from "./push-devices.ts";
import {
  deleteRagDocument as deleteRagDocumentRow,
  getRagDocumentBySource as getRagDocumentBySourceRow,
  getRagStats as getRagStatsRows,
  listRagDocuments as listRagDocumentRows,
  upsertRagDocument as upsertRagDocumentRow,
} from "./rag-documents.ts";
import {
  createSession as createSessionRow,
  deleteSession as deleteSessionRow,
  getSession as getSessionRow,
  listSessions as listSessionRows,
  renameSession as renameSessionRow,
  updateOpenCodeSessionId as updateOpenCodeSessionIdRow,
  updateSessionMode as updateSessionModeRow,
  updateSessionWorkspace as updateSessionWorkspaceRow,
} from "./sessions.ts";
import type { RagDocument, RagStats } from "./types.ts";

export type { PushDevice, UpsertPushDeviceInput } from "./push-devices.ts";
// Public types stay importable from this module (and from the package root).
export * from "./types.ts";

/**
 * PostgreSQL + Drizzle ORM persistence for Matrix business tables: sessions,
 * messages, approval requests, RAG documents, and APNs push devices.
 *
 * Transcript ownership is explicit: `sessions` + `messages` in this class are
 * the SINGLE primary transcript store (ordered parts, attachments, platform,
 * code-mode history). `@mastra/pg`'s `mastra_threads` / `mastra_messages` are a
 * derived semantic-recall + working-memory index that never feeds
 * `GET /sessions/:id`; `MatrixMemoryEngine` mirrors session lifecycle into that
 * index so semantic recall stays consistent.
 *
 * Long-term memory, workflow snapshots, evals, and telemetry are owned by
 * `@mastra/pg` `PostgresStore` via `MatrixMemoryEngine` — they intentionally
 * have no mirror in this class.
 *
 * This class is the stable public facade; Drizzle queries live in sibling
 * `db/` modules (`sessions.ts`, `messages.ts`, `approvals.ts`,
 * `rag-documents.ts`, `push-devices.ts`) backed by `src/db/schema.ts`.
 */
export class MatrixPostgresStore {
  private readonly pool: Pool;
  private readonly db: MatrixDb;
  public readonly embedder: EmbeddingProvider;
  private migratePromise?: Promise<void>;

  constructor(databaseUrl: string, embedder = new EmbeddingProvider(), pool?: Pool) {
    this.embedder = embedder;
    this.pool =
      pool ??
      new Pool({
        connectionString: databaseUrl,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 10_000,
      });
    if (typeof this.pool.on === "function") {
      this.pool.on("error", (err) => {
        console.error("[pgvector] idle pool client error:", err);
      });
    }
    this.db = createDb(this.pool);
  }

  getPool(): Pool {
    return this.pool;
  }

  getDb(): MatrixDb {
    return this.db;
  }

  /**
   * Applies pending versioned Drizzle migrations for Matrix business tables.
   * Safe to call repeatedly; failures are retried on the next call.
   */
  async migrate(): Promise<void> {
    if (!this.migratePromise) {
      this.migratePromise = migrateMatrixDatabase(this.db).catch((err) => {
        this.migratePromise = undefined;
        throw err;
      });
    }
    await this.migratePromise;
  }

  async healthCheck(): Promise<{ ok: boolean; error?: string }> {
    try {
      await this.db.execute(sql`SELECT 1`);
      return { ok: true };
    } catch (err) {
      const rootCause = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      return {
        ok: false,
        error: rootCause instanceof Error ? rootCause.message : String(rootCause),
      };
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
    return createSessionRow(this.db, input);
  }

  async updateOpenCodeSessionId(sessionId: string, opencodeSessionId: string): Promise<void> {
    await updateOpenCodeSessionIdRow(this.db, sessionId, opencodeSessionId);
  }

  async getSession(sessionId: string): Promise<Session | null> {
    return getSessionRow(this.db, sessionId);
  }

  async listSessions(limit = 50, mode?: InteractionMode): Promise<Session[]> {
    return listSessionRows(this.db, limit, mode);
  }

  async countMessages(sessionId: string, role?: MessageRole): Promise<number> {
    return countMessageRows(this.db, sessionId, role);
  }

  async updateSessionMode(
    sessionId: string,
    mode: InteractionMode,
    workspacePath?: string,
  ): Promise<Session | null> {
    return updateSessionModeRow(this.db, sessionId, mode, workspacePath);
  }

  async renameSession(sessionId: string, title: string): Promise<Session | null> {
    return renameSessionRow(this.db, sessionId, title);
  }

  async updateSessionWorkspace(sessionId: string, workspacePath: string): Promise<Session | null> {
    return updateSessionWorkspaceRow(this.db, sessionId, workspacePath);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return deleteSessionRow(this.db, sessionId);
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
    return appendMessageRow(this.db, input);
  }

  async listMessages(
    sessionId: string,
    limit = 100,
    cursor?: { beforeCreatedAt?: string; beforeId?: string },
  ): Promise<Message[]> {
    return listMessageRows(this.db, sessionId, limit, cursor);
  }

  async truncateMessages(sessionId: string, keepCount: number): Promise<number> {
    return truncateMessageRows(this.db, sessionId, keepCount);
  }

  async findMessageByClientRequestId(
    sessionId: string,
    clientRequestId: string,
  ): Promise<Message | null> {
    return findMessageByClientRequestIdRow(this.db, sessionId, clientRequestId);
  }

  async updateMessageMetadata(
    messageId: string,
    patch: Record<string, unknown>,
    options?: { touchCreatedAt?: boolean },
  ): Promise<Message | null> {
    return updateMessageMetadataRow(this.db, messageId, patch, options);
  }

  async deleteMessagesByIds(sessionId: string, ids: string[]): Promise<number> {
    return deleteMessagesByIdsRows(this.db, sessionId, ids);
  }

  async listPendingTurnMessages(): Promise<Message[]> {
    return listPendingTurnMessageRows(this.db);
  }

  async hasAssistantMessageForTurn(sessionId: string, turnId: string): Promise<boolean> {
    return hasAssistantMessageForTurnRow(this.db, sessionId, turnId);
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
    return createApprovalRequestRow(this.db, input);
  }

  async resolveApprovalRequest(input: {
    id: string;
    status: Exclude<ApprovalStatus, "pending">;
    decidedByPlatform?: ClientPlatform | null;
    reason?: string | null;
  }): Promise<ApprovalRequest | null> {
    return resolveApprovalRequestRow(this.db, input);
  }

  /**
   * Marks requests that expired while the server was offline as expired, so a
   * restart cannot resurrect stale approval cards on every connected client.
   */
  async expireStaleApprovals(): Promise<number> {
    return expireStaleApprovalRows(this.db);
  }

  async listPendingApprovals(): Promise<ApprovalRequest[]> {
    return listPendingApprovalRows(this.db);
  }

  // ---------------------------------------------------------------------------
  // APNs Push Devices
  // ---------------------------------------------------------------------------

  /** Backward-compatible alias for applying versioned business migrations. */
  async ensurePushSchema(): Promise<void> {
    await this.migrate();
  }

  async upsertPushDevice(input: UpsertPushDeviceInput): Promise<PushDevice> {
    return upsertPushDeviceRow(this.db, input);
  }

  async listPushDevices(): Promise<PushDevice[]> {
    return listPushDeviceRows(this.db);
  }

  // ---------------------------------------------------------------------------
  // RAG Document Catalog (chunk vectors live in `@mastra/pg` `PgVector`)
  // ---------------------------------------------------------------------------

  /** Backward-compatible alias for applying versioned business migrations. */
  async ensureRagSchema(): Promise<void> {
    await this.migrate();
  }

  async getRagDocumentBySource(source: string): Promise<RagDocument | null> {
    return getRagDocumentBySourceRow(this.db, source);
  }

  async upsertRagDocument(input: {
    source: string;
    title: string;
    docType: string;
    contentHash: string;
    chunkCount: number;
    metadata?: Record<string, unknown>;
  }): Promise<RagDocument> {
    return upsertRagDocumentRow(this.db, input);
  }

  async listRagDocuments(limit = 100): Promise<RagDocument[]> {
    return listRagDocumentRows(this.db, limit);
  }

  async deleteRagDocument(idOrSource: string): Promise<boolean> {
    return deleteRagDocumentRow(this.db, idOrSource);
  }

  async getRagStats(): Promise<RagStats> {
    return getRagStatsRows(this.db);
  }
}
