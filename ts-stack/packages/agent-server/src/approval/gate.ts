import type {
  ApprovalDecision,
  ApprovalRequest,
  ApprovalRiskLevel,
  ClientPlatform,
  EngineKind,
} from "@matrix-agent/shared-types";
import type { PgVectorStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";

interface PendingGate {
  request: ApprovalRequest;
  timer: ReturnType<typeof setTimeout>;
  resolve: (approved: boolean) => void;
}

export interface RequestApprovalInput {
  sessionId: string;
  engine: EngineKind;
  toolName: string;
  riskLevel: ApprovalRiskLevel;
  summary: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
}

/**
 * Suspends high-risk tool calls (shell exec, destructive file writes, AppleScript mutations)
 * until approved or denied from any connected client (CLI, Web, macOS NSPanel, iPhone APNs).
 */
export class ApprovalGate {
  private readonly store: PgVectorStore;
  private readonly bus: SSEEventBus;
  private readonly pending = new Map<string, PendingGate>();
  private readonly sessionAllowlist = new Set<string>();

  constructor(store: PgVectorStore, bus: SSEEventBus) {
    this.store = store;
    this.bus = bus;
  }

  private allowlistKey(sessionId: string, toolName: string): string {
    return `${sessionId}::${toolName}`;
  }

  async requireApproval(input: RequestApprovalInput): Promise<{ approved: boolean; request?: ApprovalRequest }> {
    if (input.riskLevel === "low") {
      return { approved: true };
    }

    if (this.sessionAllowlist.has(this.allowlistKey(input.sessionId, input.toolName))) {
      return { approved: true };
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

    const approved = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(async () => {
        this.pending.delete(request.id);
        const expired = await this.store.resolveApprovalRequest({
          id: request.id,
          status: "expired",
          reason: "Approval request timed out",
        });
        if (expired) {
          this.bus.emit(request.sessionId, "approval.resolved", { request: expired });
        }
        resolve(false);
      }, timeoutMs);

      this.pending.set(request.id, { request, timer, resolve });
    });

    return { approved, request };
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

    if (gate) {
      clearTimeout(gate.timer);
      this.pending.delete(approvalId);
      if (decision === "approve_session") {
        this.sessionAllowlist.add(this.allowlistKey(gate.request.sessionId, gate.request.toolName));
      }
      gate.resolve(decision !== "deny");
    }

    return updated;
  }

  listInMemoryPending(): ApprovalRequest[] {
    return Array.from(this.pending.values()).map((item) => item.request);
  }
}
