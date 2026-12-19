import type { OmniClient } from "@matrix-agent/client-sdk";
import type { ApprovalDecision } from "@matrix-agent/shared-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { removeCachedApproval } from "../queries/cache.ts";
import { useApprovalsQuery } from "../queries/workbench-queries.ts";
import { useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";

export function useApprovals(client: OmniClient, authSettled: boolean) {
  const queryClient = useQueryClient();
  const baseUrl = client.baseUrl;
  const approvalsQuery = useApprovalsQuery(client, authSettled);
  const pendingApprovals = approvalsQuery.data ?? [];
  const pendingForms = useOmniWorkbenchStore((s) => s.pendingForms);
  const notify = useOmniWorkbenchStore((s) => s.notify);

  const approvalMutation = useMutation({
    mutationFn: ({ approvalId, decision }: { approvalId: string; decision: ApprovalDecision }) =>
      client.submitApprovalDecision(approvalId, {
        decision,
        platform: "web",
      }),
    onSuccess: (_data, { approvalId, decision }) => {
      removeCachedApproval(queryClient, baseUrl, approvalId);
      notify(
        decision === "deny"
          ? "已拒绝"
          : decision === "approve_once"
            ? "已允许本次操作"
            : "已授予会话权限",
        decision === "deny" ? "warn" : "success",
      );
    },
    onError: (err) => {
      notify(err instanceof Error ? `提交审批失败：${err.message}` : "提交审批失败", "error");
    },
  });

  const replyApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      try {
        await approvalMutation.mutateAsync({ approvalId, decision });
      } catch {
        // onError already surfaced a toast.
      }
    },
    [approvalMutation],
  );

  const replyFormMutation = useMutation({
    mutationFn: async ({
      formId,
      answer,
    }: {
      formId: string;
      answer: Record<string, string | number | boolean | string[]>;
    }) => {
      // The form carries the session it belongs to: submitting against the
      // currently open session would answer another session's question.
      const form = useOmniWorkbenchStore.getState().pendingForms.find((f) => f.id === formId);
      if (!form) return false;
      await client.replyForm(form.sessionId, formId, answer);
      return true;
    },
    onSuccess: (submitted, { formId }) => {
      if (!submitted) return;
      useOmniWorkbenchStore.getState().removePendingForm(formId);
      notify("已回答 OpenCode 问题", "success");
    },
    onError: (err) => {
      notify(err instanceof Error ? err.message : "回答失败", "error");
    },
  });

  const replyForm = useCallback(
    async (formId: string, answer: Record<string, string | number | boolean | string[]>) => {
      try {
        await replyFormMutation.mutateAsync({ formId, answer });
      } catch {
        // onError already surfaced a toast.
      }
    },
    [replyFormMutation],
  );

  const cancelFormMutation = useMutation({
    mutationFn: async (formId: string) => {
      const form = useOmniWorkbenchStore.getState().pendingForms.find((f) => f.id === formId);
      if (!form) return false;
      await client.cancelForm(form.sessionId, formId);
      return true;
    },
    onSuccess: (cancelled, formId) => {
      if (!cancelled) return;
      useOmniWorkbenchStore.getState().removePendingForm(formId);
      notify("已取消 OpenCode 问题", "info");
    },
    onError: (err) => {
      notify(err instanceof Error ? err.message : "取消失败", "error");
    },
  });

  const cancelForm = useCallback(
    async (formId: string) => {
      try {
        await cancelFormMutation.mutateAsync(formId);
      } catch {
        // onError already surfaced a toast.
      }
    },
    [cancelFormMutation],
  );

  return {
    pendingApprovals,
    pendingForms,
    replyApproval,
    replyForm,
    cancelForm,
  };
}
