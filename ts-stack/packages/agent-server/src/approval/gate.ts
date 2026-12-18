import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type {
  ApprovalDecision,
  ApprovalRequest,
  ApprovalRiskLevel,
  ClientPlatform,
  EngineKind,
} from "@matrix-agent/shared-types";
import type { SSEEventBus } from "../bus/sse-bus.ts";

interface PendingGate {
  request: ApprovalRequest;
  timer: ReturnType<typeof setTimeout>;
  resolve: (approved: boolean, decision?: ApprovalDecision) => void;
  detachAbort?: () => void;
  /** Resource scope the session grant is pinned to (e.g. the exact shell command). */
  scope?: string;
}

/**
 * A session-level "approve for the rest of the session" grant must not leak
 * forever: entries expire (server long outlives a client session) and the
 * allowlist is FIFO-capped so a long-running process cannot grow it unboundedly.
 */
const SESSION_GRANT_TTL_MS = 24 * 60 * 60_000;
const SESSION_GRANT_LIMIT = 512;

export interface RequestApprovalInput {
  sessionId: string;
  engine: EngineKind;
  toolName: string;
  riskLevel: ApprovalRiskLevel;
  summary: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  /** Cancels the wait when the owning turn is aborted. */
  signal?: AbortSignal;
  /**
   * Narrows a session-level grant to one resource scope (e.g. the exact shell
   * command, URL, or path). Without a scope the grant covers every call of the
   * same tool for the rest of the session — never pass a bare action like
   * `shell` for operations whose arguments can vary in risk.
   */
  scope?: string;
}

/**
 * Suspends high-risk tool calls (shell exec, destructive file writes, AppleScript mutations)
 * until approved or denied from any connected client (CLI, Web, macOS NSPanel, iPhone APNs).
 */
export class ApprovalGate {
  private readonly store: MatrixPostgresStore;
  private readonly bus: SSEEventBus;
  private readonly pending = new Map<string, PendingGate>();
  private readonly sessionAllowlist = new Map<string, number>();

  constructor(store: MatrixPostgresStore, bus: SSEEventBus) {
    this.store = store;
    this.bus = bus;
  }

  private allowlistKey(sessionId: string, toolName: string, scope?: string): string {
    return scope ? `${sessionId}::${toolName}::${scope}` : `${sessionId}::${toolName}`;
  }

  private hasSessionGrant(key: string): boolean {
    const expiresAt = this.sessionAllowlist.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt < Date.now()) {
      this.sessionAllowlist.delete(key);
      return false;
    }
    return true;
  }

  /** Adds a session grant, expiring stale entries first and FIFO-evicting at the cap. */
  private addSessionGrant(key: string): void {
    const now = Date.now();
    for (const [k, expiresAt] of this.sessionAllowlist) {
      if (expiresAt < now) this.sessionAllowlist.delete(k);
    }
    while (this.sessionAllowlist.size >= SESSION_GRANT_LIMIT) {
      const oldest = this.sessionAllowlist.keys().next().value;
      if (oldest === undefined) break;
      this.sessionAllowlist.delete(oldest);
    }
    this.sessionAllowlist.set(key, now + SESSION_GRANT_TTL_MS);
  }

  async requireApproval(input: RequestApprovalInput): Promise<{
    approved: boolean;
    request?: ApprovalRequest;
    decision?: ApprovalDecision;
  }> {
    // Never approve or queue an approval for a turn that was already aborted,
    // even when a low-risk classification or session grant would otherwise pass.
    if (input.signal?.aborted) {
      return { approved: false };
    }

    if (input.riskLevel === "low") {
      return { approved: true };
    }

    if (this.hasSessionGrant(this.allowlistKey(input.sessionId, input.toolName, input.scope))) {
      return { approved: true, decision: "approve_session" };
    }

    const timeoutMs = input.timeoutMs ?? 5 * 60_000;
    const expiresAt = new Date(Date.now() + timeoutMs);

    const request = await this.store.createApprovalRequest({
      sessionId: input.sessionId,
      engine: input.engine,
      toolName: input.toolName,
      riskLevel: input.riskLevel,
      summary: input.summary,
      payload: input.payload,
      expiresAt,
    });

    this.bus.emit(input.sessionId, "approval.requested", { request });

    const denyAbortedRequest = async (
      reason: string,
    ): Promise<{ approved: boolean; request: ApprovalRequest }> => {
      const denied = await this.store.resolveApprovalRequest({
        id: request.id,
        status: "denied",
        reason,
      });
      if (denied) {
        this.bus.emit(request.sessionId, "approval.resolved", { request: denied });
      }
      return { approved: false, request: denied ?? request };
    };

    // The signal may have aborted while the DB insert was in flight.
    if (input.signal?.aborted) {
      try {
        return await denyAbortedRequest("Turn aborted before approval was requested");
      } catch {
        return { approved: false, request };
      }
    }

    let settled = false;
    let abortStarted = false;
    let detachAbort: (() => void) | undefined;
    let decided: ApprovalDecision | undefined;

    const approved = await new Promise<boolean>((resolve) => {
      const finish = (value: boolean, decision?: ApprovalDecision) => {
        if (settled) return;
        settled = true;
        decided = decision;
        detachAbort?.();
        resolve(value);
      };

      const timer = setTimeout(async () => {
        // Keep the in-memory gate until the DB transition is decided so a
        // concurrent submitDecision can still resolve the waiter coherently.
        try {
          const expired = await this.store.resolveApprovalRequest({
            id: request.id,
            status: "expired",
            reason: "Approval request timed out",
          });
          if (expired) {
            this.bus.emit(request.sessionId, "approval.resolved", { request: expired });
          }
        } catch {
          // Never leave the engine waiting forever on a DB failure.
        } finally {
          this.pending.delete(request.id);
          finish(false);
        }
      }, timeoutMs);

      const onAbort = async () => {
        if (settled || abortStarted) return;
        abortStarted = true;
        clearTimeout(timer);
        try {
          await denyAbortedRequest("Turn aborted by user");
        } catch {
          // Aborting must still release the engine even if persistence fails.
        } finally {
          this.pending.delete(request.id);
          finish(false);
        }
      };

      detachAbort = () => input.signal?.removeEventListener("abort", onAbort);
      this.pending.set(request.id, {
        request,
        timer,
        resolve: finish,
        detachAbort,
        scope: input.scope,
      });

      if (input.signal?.aborted) {
        void onAbort();
      } else {
        input.signal?.addEventListener("abort", onAbort, { once: true });
        // Close the small race where the signal aborted between the check above
        // and listener registration.
        if (input.signal?.aborted) void onAbort();
      }
    });

    return { approved, request, ...(decided ? { decision: decided } : {}) };
  }

  async submitDecision(
    approvalId: string,
    decision: ApprovalDecision,
    platform: ClientPlatform,
    reason?: string,
  ): Promise<ApprovalRequest | null> {
    const gate = this.pending.get(approvalId);
    const status = decision === "deny" ? "denied" : "approved";

    const updated = await this.store.resolveApprovalRequest({
      id: approvalId,
      status,
      decidedByPlatform: platform,
      reason: reason ?? null,
    });

    if (updated) {
      this.bus.emit(updated.sessionId, "approval.resolved", { request: updated });
    }

    if (!gate) return updated;

    clearTimeout(gate.timer);
    gate.detachAbort?.();
    this.pending.delete(approvalId);

    if (!updated) {
      // Someone else (timeout/abort) already resolved this request.
      gate.resolve(false);
      return updated;
    }

    if (decision === "approve_session") {
      this.addSessionGrant(
        this.allowlistKey(gate.request.sessionId, gate.request.toolName, gate.scope),
      );
    }
    gate.resolve(decision !== "deny", decision);

    return updated;
  }

  listInMemoryPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((item) => item.request);
  }

  /** Drops pending waits and session-scoped permission grants on session delete. */
  forgetSession(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const key of Array.from(this.sessionAllowlist.keys())) {
      if (key.startsWith(prefix)) this.sessionAllowlist.delete(key);
    }

    for (const [id, gate] of Array.from(this.pending)) {
      if (gate.request.sessionId !== sessionId) continue;
      clearTimeout(gate.timer);
      gate.detachAbort?.();
      this.pending.delete(id);
      gate.resolve(false);
    }
  }
}
