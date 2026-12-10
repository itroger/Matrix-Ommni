import type { Pool } from "pg";
import type {
  ApprovalRequest,
  ApprovalRiskLevel,
  ApprovalStatus,
  ClientPlatform,
  EngineKind,
} from "@matrix-agent/shared-types";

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
