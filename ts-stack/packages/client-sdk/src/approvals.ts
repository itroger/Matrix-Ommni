import type { ApprovalDecisionRequest, ApprovalRequest } from "@matrix-agent/shared-types";
import { MATRIX_API, type OmniHttpContext, requestJson } from "./http.ts";

export async function listPendingApprovals(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<ApprovalRequest[]> {
  const data = await requestJson<{ approvals: ApprovalRequest[] }>(
    ctx,
    "listPendingApprovals",
    `${MATRIX_API}/approvals/pending`,
    { signal },
  );
  return data.approvals;
}

export async function submitApprovalDecision(
  ctx: OmniHttpContext,
  approvalId: string,
  input: ApprovalDecisionRequest,
  signal?: AbortSignal,
): Promise<ApprovalRequest> {
  const data = await requestJson<{ approval: ApprovalRequest }>(
    ctx,
    "submitApprovalDecision",
    `${MATRIX_API}/approvals/${encodeURIComponent(approvalId)}/decision`,
    { method: "POST", body: input, includeErrorBody: true, signal },
  );
  return data.approval;
}
