import type {
  ApprovalDecision,
  ApprovalRequest,
  FormRequest,
} from "@matrix-agent/shared-types";
import { useOmniWorkbenchStore } from "../../state/omni-workbench-store.ts";
import { ApprovalBanner } from "./ApprovalBanner.tsx";
import { Composer, type ComposerProps } from "./Composer.tsx";
import { TranscriptView, type TranscriptViewProps } from "./TranscriptView.tsx";

/**
 * Narrow subscription boundary for high-frequency stream state.
 *
 * The Workbench root deliberately does not subscribe to `transcript` /
 * `liveTps` / `isRunning`: doing so would re-render the sidebar, header, diff
 * inspector and every message row on each SSE token delta. This component is
 * the only place that subscribes to the transcript, so per-token re-renders
 * are contained to the conversation column (and, thanks to React.memo'd
 * rows inside TranscriptView, to the single streaming message).
 */
export interface ConversationStageProps
  extends Pick<
      TranscriptViewProps,
      | "onQuickPrompt"
      | "onInspectDiff"
      | "onRecallMessage"
      | "onRegenerateMessage"
      | "onRetryFailedMessage"
      | "onEditAndResend"
      | "speakingMessageId"
      | "loadingTtsMessageId"
      | "onSpeakMessage"
    >,
    Required<Pick<TranscriptViewProps, "onReplyForm" | "onCancelForm">> {
  /** Composer configuration; variant/isRunning/disabled are derived locally. */
  composerProps: Omit<ComposerProps, "variant" | "isRunning" | "liveTps" | "disabled">;
  onApprovalDecision: (approvalId: string, decision: ApprovalDecision) => void;
  pendingApprovals: ApprovalRequest[];
}

export function ConversationStage({
  composerProps,
  onApprovalDecision,
  pendingApprovals,
  ...transcriptProps
}: ConversationStageProps) {
  const transcript = useOmniWorkbenchStore((s) => s.transcript);
  const activeSessionId = useOmniWorkbenchStore((s) => s.activeSession?.id ?? null);
  const isRunning = useOmniWorkbenchStore((s) => s.isRunning);
  const pendingForms = useOmniWorkbenchStore((s) => s.pendingForms);

  const isEmpty = transcript.length === 0;
  const pendingForm: FormRequest | null = pendingForms[0] ?? null;
  const composerBlocked = pendingApprovals.length > 0 || pendingForms.length > 0;

  return (
    <>
      {/* Streaming Transcript (with centered Hero Composer when empty) */}
      <TranscriptView
        {...transcriptProps}
        entries={transcript}
        sessionId={activeSessionId}
        isRunning={isRunning}
        heroComposer={
          isEmpty ? <Composer {...composerProps} variant="hero" isRunning={false} /> : undefined
        }
        pendingForm={pendingForm}
      />

      {/* High-Risk Permission Approval Gate */}
      {pendingApprovals.length > 0 && (
        <div className="px-3 sm:px-4">
          <ApprovalBanner
            request={pendingApprovals[0]!}
            queueCount={pendingApprovals.length}
            onDecision={onApprovalDecision}
          />
        </div>
      )}

      {/* Docked Bottom Composer (shown once conversation has started) */}
      {!isEmpty && (
        <Composer
          {...composerProps}
          variant="docked"
          isRunning={isRunning}
          disabled={composerBlocked}
        />
      )}
    </>
  );
}
