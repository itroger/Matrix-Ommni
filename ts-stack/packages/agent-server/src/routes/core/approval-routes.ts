import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { ApprovalDecisionRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import type { ApprovalGate } from "../../approval/gate.ts";
import { readJsonBody } from "../request-validation.ts";

export interface ApprovalRoutesDeps {
  store: MatrixPostgresStore;
  approvalGate: ApprovalGate;
}

/** High-risk permission approval endpoints. */
export function registerApprovalRoutes(
  app: Hono,
  basePath: string,
  deps: ApprovalRoutesDeps,
): void {
  const { store, approvalGate } = deps;

  app.get(`${basePath}/approvals/pending`, async (c) => {
    const approvals = await store.listPendingApprovals();
    return c.json({ approvals });
  });

  app.post(`${basePath}/approvals/:id/decision`, async (c) => {
    const approvalId = c.req.param("id");
    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = ApprovalDecisionRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid decision", details: parsed.error.flatten() }, 400);
    }

    const updated = await approvalGate.submitDecision(
      approvalId,
      parsed.data.decision,
      parsed.data.platform,
      parsed.data.reason,
    );

    if (!updated) return c.json({ error: "Approval request not found" }, 404);
    return c.json({ approval: updated });
  });
}
