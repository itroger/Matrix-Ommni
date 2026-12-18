import type {
  ApprovalRiskLevel,
  ApprovalStatus,
  ClientPlatform,
  EngineKind,
  InteractionMode,
  MessageRole,
  ModelTier,
} from "@matrix-agent/shared-types";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Drizzle ORM schema for Matrix Agent business tables.
 *
 * NOTE: Long-term memory, workflow snapshots, eval runs, telemetry spans, and
 * vector chunk indexes are owned by `@mastra/pg` (`PostgresStore` / `PgVector`)
 * and are intentionally excluded from this schema.
 */

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    mode: text("mode").$type<InteractionMode>().notNull().default("chat"),
    title: text("title").notNull().default("New Session"),
    workspacePath: text("workspace_path"),
    mastraThreadId: text("mastra_thread_id"),
    opencodeSessionId: text("opencode_session_id"),
    modelTier: text("model_tier").$type<ModelTier>().notNull().default("local"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_sessions_updated_at").on(table.updatedAt.desc()),
    index("idx_sessions_mode_updated").on(table.mode, table.updatedAt.desc()),
    check("sessions_mode_check", sql`${table.mode} IN ('chat', 'code')`),
    check("sessions_model_tier_check", sql`${table.modelTier} IN ('local', 'cloud-fast')`),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    role: text("role").$type<MessageRole>().notNull(),
    mode: text("mode").$type<InteractionMode>().notNull(),
    platform: text("platform").$type<ClientPlatform>(),
    content: text("content").notNull(),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("idx_messages_session_created").on(table.sessionId, table.createdAt.asc()),
    index("idx_messages_session_created_id").on(
      table.sessionId,
      table.createdAt.desc(),
      table.id.desc(),
    ),
    index("idx_messages_pending_turns")
      .on(table.createdAt.asc(), table.id.asc())
      .where(
        sql`${table.role} = 'user' AND (${table.metadata}->>'turnState') IN ('queued', 'running')`,
      ),
    uniqueIndex("idx_messages_session_client_request")
      .on(table.sessionId, sql`(${table.metadata}->>'clientRequestId')`)
      .where(sql`${table.role} = 'user' AND ${table.metadata} ? 'clientRequestId'`),
    check("messages_role_check", sql`${table.role} IN ('system', 'user', 'assistant', 'tool')`),
    check("messages_mode_check", sql`${table.mode} IN ('chat', 'code')`),
    check("messages_platform_check", sql`${table.platform} IN ('cli', 'web', 'macos', 'ios')`),
  ],
);

export const approvalRequests = pgTable(
  "approval_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sessionId: uuid("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    engine: text("engine").$type<EngineKind>().notNull(),
    toolName: text("tool_name").notNull(),
    riskLevel: text("risk_level").$type<ApprovalRiskLevel>().notNull(),
    summary: text("summary").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    status: text("status").$type<ApprovalStatus>().notNull().default("pending"),
    decidedByPlatform: text("decided_by_platform").$type<ClientPlatform>(),
    reason: text("reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => [
    index("idx_approval_requests_status").on(table.status, table.createdAt.desc()),
    index("idx_approval_requests_session_id").on(table.sessionId),
    check("approval_requests_engine_check", sql`${table.engine} IN ('mastra', 'opencode')`),
    check(
      "approval_requests_risk_level_check",
      sql`${table.riskLevel} IN ('low', 'medium', 'high', 'critical')`,
    ),
    check(
      "approval_requests_status_check",
      sql`${table.status} IN ('pending', 'approved', 'denied', 'expired')`,
    ),
    check(
      "approval_requests_decided_by_platform_check",
      sql`${table.decidedByPlatform} IN ('cli', 'web', 'macos', 'ios')`,
    ),
  ],
);

export const ragDocuments = pgTable(
  "rag_documents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source").notNull().unique(),
    title: text("title").notNull(),
    docType: text("doc_type").notNull().default("text"),
    contentHash: text("content_hash").notNull(),
    chunkCount: integer("chunk_count").notNull().default(0),
    metadata: jsonb("metadata")
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index("idx_rag_documents_updated_at").on(table.updatedAt.desc())],
);

export const pushDevices = pgTable(
  "push_devices",
  {
    platform: text("platform").$type<ClientPlatform>().notNull(),
    deviceToken: text("device_token").notNull(),
    liveActivityToken: text("live_activity_token"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.platform, table.deviceToken] }),
    index("idx_push_devices_device_token").on(table.deviceToken),
    check("push_devices_platform_check", sql`${table.platform} IN ('cli', 'web', 'macos', 'ios')`),
  ],
);

export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type MessageRow = typeof messages.$inferSelect;
export type NewMessageRow = typeof messages.$inferInsert;
export type ApprovalRequestRow = typeof approvalRequests.$inferSelect;
export type NewApprovalRequestRow = typeof approvalRequests.$inferInsert;
export type RagDocumentRow = typeof ragDocuments.$inferSelect;
export type NewRagDocumentRow = typeof ragDocuments.$inferInsert;
export type PushDeviceRow = typeof pushDevices.$inferSelect;
export type NewPushDeviceRow = typeof pushDevices.$inferInsert;

export const schema = {
  sessions,
  messages,
  approvalRequests,
  ragDocuments,
  pushDevices,
};
