"use client";

import { CheckIcon, XIcon } from "@matrix-agent/markdown-renderer";
import type { ApprovalDecision, ApprovalRequest } from "@matrix-agent/shared-types";
import { memo } from "react";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

export interface ApprovalBannerProps {
  request: ApprovalRequest;
  queueCount: number;
  onDecision: (approvalId: string, decision: ApprovalDecision) => void;
}

/** Memoized: keeps the banner out of ConversationStage's per-token renders. */
export const ApprovalBanner = memo(function ApprovalBanner({
  request,
  queueCount,
  onDecision,
}: ApprovalBannerProps) {
  const command = Array.isArray(request.payload?.command)
    ? `$ ${(request.payload.command as string[]).join(" ")}`
    : typeof request.payload?.filePath === "string"
      ? `→ ${request.payload.filePath}`
      : null;

  const riskVariant =
    request.riskLevel === "critical" || request.riskLevel === "high"
      ? "danger"
      : request.riskLevel === "medium"
        ? "warning"
        : "muted";

  return (
    <div className="mx-auto mb-3 w-full max-w-3xl rounded-xl border border-terracotta/45 bg-surface px-4 py-3 shadow-lg">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge variant={riskVariant}>{request.riskLevel.toUpperCase()}</Badge>
          <span className="text-xs font-semibold text-ink">Approval required</span>
          <span className="font-mono text-xs text-ink-dim">· {request.toolName}</span>
        </div>
        {queueCount > 1 && (
          <span className="font-mono text-[11px] text-ink-dim">1 of {queueCount}</span>
        )}
      </div>

      <p className="mt-1.5 text-sm text-ink">{request.summary}</p>
      {command && (
        <pre className="mt-2 overflow-x-auto rounded-lg border border-border bg-sidebar px-3 py-1.5 font-mono text-xs text-amber">
          {command}
        </pre>
      )}

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          variant="primary"
          size="sm"
          onClick={() => onDecision(request.id, "approve_once")}
        >
          <CheckIcon className="h-3.5 w-3.5" />
          Approve once
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => onDecision(request.id, "approve_session")}
        >
          Approve session
        </Button>
        <Button
          variant="danger"
          size="sm"
          onClick={() => onDecision(request.id, "deny")}
        >
          <XIcon className="h-3.5 w-3.5" />
          Deny
        </Button>
      </div>
    </div>
  );
});
