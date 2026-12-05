"use client";

import type { OmniClient } from "@matrix-agent/client-sdk";
import type { ApprovalDecision } from "@matrix-agent/shared-types";
import { useCallback } from "react";
import { useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";

export function useApprovals(client: OmniClient) {
  const pendingApprovals = useOmniWorkbenchStore((s) => s.pendingApprovals);
  const pendingForms = useOmniWorkbenchStore((s) => s.pendingForms);
  const notify = useOmniWorkbenchStore((s) => s.notify);

  const replyApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      try {
        await client.submitApprovalDecision(approvalId, {
          decision,
          platform: "web",
        });
        useOmniWorkbenchStore.getState().removePendingApproval(approvalId);
        notify(
          decision === "deny" ? "Action denied" : "Approved",
          decision === "deny" ? "warn" : "success",
        );
      } catch (err) {
        notify(err instanceof Error ? err.message : "Failed to submit decision", "error");
      }
    },
    [client, notify],
  );

  const replyForm = useCallback(
    async (formId: string, answer: Record<string, string | number | boolean | string[]>) => {
      const sid = useOmniWorkbenchStore.getState().activeSession?.id;
      if (!sid) return;
      try {
        await client.replyForm(sid, formId, answer);
        useOmniWorkbenchStore.getState().removePendingForm(formId);
        notify("已回答 OpenCode 问题", "success");
      } catch (err) {
        notify(err instanceof Error ? err.message : "回答失败", "error");
      }
    },
    [client, notify],
  );

  const cancelForm = useCallback(
    async (formId: string) => {
      const sid = useOmniWorkbenchStore.getState().activeSession?.id;
      if (!sid) return;
      try {
        await client.cancelForm(sid, formId);
        useOmniWorkbenchStore.getState().removePendingForm(formId);
        notify("已取消 OpenCode 问题", "info");
      } catch (err) {
        notify(err instanceof Error ? err.message : "取消失败", "error");
      }
    },
    [client, notify],
  );

  return {
    pendingApprovals,
    pendingForms,
    replyApproval,
    replyForm,
    cancelForm,
  };
}
