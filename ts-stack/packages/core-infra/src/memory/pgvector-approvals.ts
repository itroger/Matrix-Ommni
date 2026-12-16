import type {
  ApprovalRequest,
  ApprovalRiskLevel,
  ApprovalStatus,
  ClientPlatform,
  EngineKind,
} from "@matrix-agent/shared-types";
import { and, asc, eq, gt, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { MatrixDb } from "../db/client.ts";
import { type ApprovalRequestRow, approvalRequests } from "../db/schema.ts";

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Maps an `approval_requests` Drizzle row onto the public `ApprovalRequest` shape. */
export function mapApprovalRow(row: ApprovalRequestRow): ApprovalRequest {
  return {
    id: row.id,
    sessionId: row.sessionId,
    engine: row.engine,
    toolName: row.toolName,
    riskLevel: row.riskLevel,
    summary: row.summary,
    payload: row.payload ?? {},
    status: row.status,
    decidedByPlatform: row.decidedByPlatform ?? null,
    reason: row.reason ?? null,
    expiresAt: row.expiresAt ? toIsoString(row.expiresAt) : null,
    createdAt: toIsoString(row.createdAt),
    decidedAt: row.decidedAt ? toIsoString(row.decidedAt) : null,
  };
}

// ---------------------------------------------------------------------------
// Approval Requests
// ---------------------------------------------------------------------------

export async function createApprovalRequest(
  db: MatrixDb,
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
  const [row] = await db
    .insert(approvalRequests)
    .values({
      sessionId: input.sessionId,
      engine: input.engine,
      toolName: input.toolName,
      riskLevel: input.riskLevel,
      summary: input.summary,
      payload: input.payload,
      expiresAt: input.expiresAt ?? null,
    })
    .returning();
  return mapApprovalRow(row!);
}

export async function resolveApprovalRequest(
  db: MatrixDb,
  input: {
    id: string;
    status: Exclude<ApprovalStatus, "pending">;
    decidedByPlatform?: ClientPlatform | null;
    reason?: string | null;
  },
): Promise<ApprovalRequest | null> {
  const [row] = await db
    .update(approvalRequests)
    .set({
      status: input.status,
      decidedByPlatform: input.decidedByPlatform ?? null,
      reason: input.reason ?? null,
      decidedAt: sql`NOW()`,
    })
    .where(and(eq(approvalRequests.id, input.id), eq(approvalRequests.status, "pending")))
    .returning();
  return row ? mapApprovalRow(row) : null;
}

/**
 * Marks requests that expired while the server was offline as expired, so a
 * restart cannot resurrect stale approval cards on every connected client.
 */
export async function expireStaleApprovals(db: MatrixDb): Promise<number> {
  const expired = await db
    .update(approvalRequests)
    .set({
      status: "expired",
      reason: sql`COALESCE(${approvalRequests.reason}, 'Expired before the server restarted')`,
      decidedAt: sql`NOW()`,
    })
    .where(
      and(
        eq(approvalRequests.status, "pending"),
        isNotNull(approvalRequests.expiresAt),
        lt(approvalRequests.expiresAt, sql`NOW()`),
      ),
    )
    .returning({ id: approvalRequests.id });
  return expired.length;
}

export async function listPendingApprovals(db: MatrixDb): Promise<ApprovalRequest[]> {
  const rows = await db
    .select()
    .from(approvalRequests)
    .where(
      and(
        eq(approvalRequests.status, "pending"),
        or(isNull(approvalRequests.expiresAt), gt(approvalRequests.expiresAt, sql`NOW()`)),
      ),
    )
    .orderBy(asc(approvalRequests.createdAt));
  return rows.map((row) => mapApprovalRow(row));
}
