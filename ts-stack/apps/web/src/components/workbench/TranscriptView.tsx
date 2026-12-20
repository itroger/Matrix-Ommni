import type { TranscriptEntry } from "@matrix-agent/client-sdk";
import {
  AssistantTurnRow,
  ChevronDownIcon,
  CopyButton,
  IconActionButton,
  isImageTool,
  MatrixLogoIcon,
  RefreshIcon,
  UserTurnRow,
} from "@matrix-agent/markdown-renderer";
import type {
  ChatAttachment,
  CodeDiffPayload,
  FormRequest,
  InteractionMode,
} from "@matrix-agent/shared-types";
import { displayModelLabel, formatClock, formatElapsedMs } from "@matrix-agent/shared-types";
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { DiffIcon, StopIcon, VolumeIcon } from "../icons.tsx";
import { FormBanner } from "./FormBanner.tsx";
import { planTranscriptScroll, shouldShowJumpButton } from "./transcript-scroll.ts";

function DiffChips({
  diffs,
  entryId,
  onInspectDiff,
}: {
  diffs: CodeDiffPayload[];
  entryId: string;
  onInspectDiff: (diff: CodeDiffPayload) => void;
}) {
  if (diffs.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap gap-2">
      {diffs.map((diff) => (
        <button
          key={`${entryId}-${diff.filePath}`}
          type="button"
          onClick={() => onInspectDiff(diff)}
          className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-amber/35 bg-amber/10 px-2.5 py-1 font-mono text-xs text-amber transition-colors hover:bg-amber/20 cursor-pointer"
        >
          <DiffIcon className="h-3.5 w-3.5" />
          <span className="min-w-0 break-all">{diff.filePath}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Memoized transcript rows. The SSE reducer only recreates the entry object
 * that is currently streaming (all other rows keep referential identity), so
 * a token delta re-renders exactly one row instead of the whole history.
 * Parents must keep the callback props referentially stable for this to hold.
 */
const SystemRow = memo(function SystemRow({ entry }: { entry: TranscriptEntry }) {
  return (
    <div className="flex items-center justify-center gap-3 py-1 font-mono text-[11px] text-ink-dim">
      <span className="h-px flex-1 bg-border/60" />
      <span>{entry.content}</span>
      <span className="h-px flex-1 bg-border/60" />
    </div>
  );
});

interface UserRowProps {
  entry: TranscriptEntry;
  idx: number;
  isRunning: boolean;
  isEditing: boolean;
  editingText: string;
  editingAttachments: ChatAttachment[];
  onStartEdit: (idx: number, content: string, attachments: ChatAttachment[]) => void;
  onCancelEdit: () => void;
  onEditingTextChange: (text: string) => void;
  onEditingAttachmentsChange: (attachments: ChatAttachment[]) => void;
  onCommitEdit: (idx: number) => void;
  onRecallMessage: (idx: number) => void;
  onRetryFailedMessage: (idx: number) => void;
}

const UserRow = memo(function UserRow({
  entry,
  idx,
  isRunning,
  isEditing,
  editingText,
  editingAttachments,
  onStartEdit,
  onCancelEdit,
  onEditingTextChange,
  onEditingAttachmentsChange,
  onCommitEdit,
  onRecallMessage,
  onRetryFailedMessage,
}: UserRowProps) {
  return (
    <UserTurnRow
      content={entry.content}
      entryId={entry.id}
      attachments={entry.attachments ?? []}
      isRunning={isRunning}
      isEditing={isEditing}
      editingText={editingText}
      editingAttachments={editingAttachments}
      onEditingAttachmentsChange={onEditingAttachmentsChange}
      onStartEdit={() => onStartEdit(idx, entry.content, entry.attachments ?? [])}
      onCancelEdit={onCancelEdit}
      onEditingTextChange={onEditingTextChange}
      onCommitEdit={() => onCommitEdit(idx)}
      onRecall={() => onRecallMessage(idx)}
      failed={entry.failed === true}
      error={entry.error}
      onRetry={() => onRetryFailedMessage(idx)}
      retryDisabled={isRunning}
    />
  );
});

interface AssistantRowProps {
  entry: TranscriptEntry;
  idx: number;
  isRunning: boolean;
  pendingForm: FormRequest | null;
  speakingMessageId?: string | null;
  loadingTtsMessageId?: string | null;
  onInspectDiff: (diff: CodeDiffPayload) => void;
  onRegenerateMessage: (idx: number) => void;
  onSpeakMessage?: (id: string, text: string) => void;
}

const AssistantRow = memo(function AssistantRow({
  entry,
  idx,
  isRunning,
  pendingForm,
  speakingMessageId,
  loadingTtsMessageId,
  onInspectDiff,
  onRegenerateMessage,
  onSpeakMessage,
}: AssistantRowProps) {
  const elapsedSec = formatElapsedMs(entry.startedAtMs, entry.completedAtMs);
  const hasImageTool = entry.parts.some((part) => part.kind === "tool" && isImageTool(part));
  const copyText = hasImageTool
    ? ""
    : entry.parts
        .filter((part) => part.kind === "text")
        .map((part) => part.text)
        .join("\n\n");
  const clock = formatClock(entry.createdAt, entry.completedAtMs);

  const actions = (
    <div className="flex flex-wrap items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
      {copyText.length > 0 && <CopyButton text={copyText} />}
      {copyText.length > 0 && onSpeakMessage && (
        <IconActionButton
          label={
            speakingMessageId === entry.id
              ? "停止朗读"
              : loadingTtsMessageId === entry.id
                ? "正在合成…"
                : "朗读"
          }
          disabled={loadingTtsMessageId === entry.id}
          onClick={() => onSpeakMessage(entry.id, copyText)}
        >
          {speakingMessageId === entry.id ? (
            <StopIcon className="h-3.5 w-3.5 text-terracotta" />
          ) : (
            <VolumeIcon className="h-3.5 w-3.5" />
          )}
        </IconActionButton>
      )}
      <IconActionButton label="重做" disabled={isRunning} onClick={() => onRegenerateMessage(idx)}>
        <RefreshIcon className="h-3.5 w-3.5" />
      </IconActionButton>
      <span className="ml-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-dim">
        <span className={entry.mode === "code" ? "text-amber" : "text-terracotta"}>
          {entry.mode === "code" ? "Code" : "Chat"}
        </span>
        {entry.modelId && <span>· {displayModelLabel(entry.modelId)}</span>}
        {elapsedSec && <span>· {elapsedSec}</span>}
        {entry.usage && entry.usage.promptTokens + entry.usage.completionTokens > 0 && (
          <span>
            · {(entry.usage.promptTokens + entry.usage.completionTokens).toLocaleString()} tok
          </span>
        )}
        {clock && <span>· {clock}</span>}
      </span>
    </div>
  );

  return (
    <AssistantTurnRow
      parts={entry.parts}
      elapsedSec={elapsedSec}
      streaming={entry.streaming}
      startedAtMs={entry.startedAtMs}
      phase={entry.phase}
      phaseStartedAt={entry.phaseStartedAt}
      activeToolName={entry.activeToolName}
      error={entry.error}
      interrupted={entry.interrupted}
      hideRunningQuestion={Boolean(pendingForm)}
      extra={<DiffChips diffs={entry.diffs} entryId={entry.id} onInspectDiff={onInspectDiff} />}
      actions={actions}
      onRetry={() => onRegenerateMessage(idx)}
      retryDisabled={isRunning}
    />
  );
});

export interface TranscriptViewProps {
  entries: TranscriptEntry[];
  /** Active session identity; switching sessions resets scroll/jump state. */
  sessionId?: string | null;
  isRunning?: boolean;
  heroComposer?: ReactNode;
  /** Pending OpenCode question, rendered inline as the latest transcript card. */
  pendingForm?: FormRequest | null;
  onReplyForm?: (
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ) => void;
  onCancelForm?: (formId: string) => void;
  onQuickPrompt: (prompt: string, targetMode?: InteractionMode) => void;
  onInspectDiff: (diff: CodeDiffPayload) => void;
  onRecallMessage: (index: number) => void;
  onRegenerateMessage: (index: number) => void;
  onRetryFailedMessage: (index: number) => void;
  onEditAndResend: (index: number, content: string, attachments: ChatAttachment[]) => void;
  speakingMessageId?: string | null;
  loadingTtsMessageId?: string | null;
  onSpeakMessage?: (id: string, text: string) => void;
}

const QUICK_STARTS: Array<{
  label: string;
  prompt: string;
  mode: InteractionMode;
}> = [
  {
    label: "今日日程与备忘",
    prompt: "帮我查看今天的日历日程，并整理需要优先处理的事项",
    mode: "chat",
  },
  {
    label: "打开 Chrome 搜索",
    prompt: "打开 Chrome 搜索 OpenCode 2.0 最新特性",
    mode: "chat",
  },
  {
    label: "审阅工作区状态",
    prompt: "检查当前 Git 工作区变更状态并总结模块结构",
    mode: "code",
  },
  {
    label: "代码重构与 Diff",
    prompt: "审阅最近修改的代码并给出最小化重构 Diff 建议",
    mode: "code",
  },
];

export function TranscriptView({
  entries,
  sessionId,
  isRunning = false,
  heroComposer,
  pendingForm,
  onReplyForm,
  onCancelForm,
  onQuickPrompt,
  onInspectDiff,
  onRecallMessage,
  onRegenerateMessage,
  onRetryFailedMessage,
  onEditAndResend,
  speakingMessageId,
  loadingTtsMessageId,
  onSpeakMessage,
}: TranscriptViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  const lastSessionIdRef = useRef<string | null | undefined>(sessionId);
  const lastUserIdRef = useRef<string | undefined>(undefined);
  const pendingFormId = pendingForm?.id;
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [editingAttachments, setEditingAttachments] = useState<ChatAttachment[]>([]);

  // Stable identities: these are passed into memoized rows, so they must not
  // change on every TranscriptView render (which happens per SSE token).
  const startEdit = useCallback((idx: number, content: string, attachments: ChatAttachment[]) => {
    setEditingIndex(idx);
    setEditingText(content);
    setEditingAttachments(attachments.map((attachment) => ({ ...attachment })));
  }, []);

  const cancelEdit = useCallback(() => {
    setEditingIndex(null);
    setEditingText("");
    setEditingAttachments([]);
  }, []);

  const commitEdit = useCallback(
    (idx: number) => {
      const trimmed = editingText.trim();
      if (!trimmed) return;
      setEditingIndex(null);
      setEditingText("");
      setEditingAttachments([]);
      onEditAndResend(idx, trimmed, editingAttachments);
    },
    [editingAttachments, editingText, onEditAndResend],
  );

  useEffect(() => {
    const sessionChanged = sessionId !== lastSessionIdRef.current;
    if (sessionChanged) lastSessionIdRef.current = sessionId;

    const el = scrollRef.current;
    if (!el) {
      if (sessionChanged) setShowJump(false);
      return;
    }
    // Always jump to the bottom when the user sends a new message.
    const lastUser = [...entries].reverse().find((e) => e.role === "user");
    const userJustSent = lastUser && lastUser.id !== lastUserIdRef.current;
    lastUserIdRef.current = lastUser?.id;
    const plan = planTranscriptScroll({
      sessionChanged,
      metrics: {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
      },
      userJustSent: Boolean(userJustSent),
      streaming: entries[entries.length - 1]?.streaming ?? false,
      hasPendingForm: pendingFormId !== undefined,
    });
    setShowJump(plan.showJump);
    if (plan.behavior) el.scrollTo({ top: el.scrollHeight, behavior: plan.behavior });
  }, [entries, pendingFormId, sessionId]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setShowJump(
      shouldShowJumpButton({
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
      }),
    );
  };

  const jumpToBottom = () => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  };

  // Claude / Claude Code Centered Welcome Hero + Centered Floating Input
  if (entries.length === 0 && !pendingForm) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto overscroll-contain px-3 pb-8 pt-6 sm:px-4 sm:pb-12">
        <div className="w-full max-w-2xl">
          {/* Editorial Greeting */}
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="flex items-center justify-center gap-3">
              <MatrixLogoIcon className="h-8 w-8 shrink-0 text-ink sm:h-9 sm:w-9" />
              <h1 className="font-serif text-[28px] font-normal tracking-[-0.02em] text-ink sm:text-[34px]">
                今天想完成什么？
              </h1>
            </div>
            <p className="mt-2 text-sm text-ink-dim">
              可以直接提问，也可以选择工作区处理项目任务。
            </p>
          </div>

          {/* Centered Floating Composer */}
          {heroComposer}

          {/* Curated Claude-Style Quick Pills */}
          <div className="mt-4 grid grid-cols-2 items-center justify-center gap-2 sm:flex sm:flex-wrap">
            {QUICK_STARTS.map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => onQuickPrompt(item.prompt, item.mode)}
                className="inline-flex items-center justify-center gap-1.5 rounded-full border border-border bg-surface/75 px-2.5 py-2 sm:px-3.5 sm:py-1.5 text-xs text-ink-muted transition-all hover:border-border-strong hover:bg-surface hover:text-ink cursor-pointer"
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    item.mode === "code" ? "bg-amber" : "bg-terracotta",
                  )}
                />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="flex-1 overflow-y-auto overscroll-contain px-3 py-4 sm:px-4 sm:py-6"
      >
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 sm:gap-7">
          {entries.map((entry, idx) => {
            if (entry.role === "system") {
              return <SystemRow key={entry.id} entry={entry} />;
            }

            // Claude-Style Soft Warm Rounded User Message Card with Edit, Copy & Recall
            if (entry.role === "user") {
              return (
                <UserRow
                  key={entry.id}
                  entry={entry}
                  idx={idx}
                  isRunning={isRunning}
                  isEditing={editingIndex === idx}
                  editingText={editingText}
                  editingAttachments={editingIndex === idx ? editingAttachments : []}
                  onStartEdit={startEdit}
                  onCancelEdit={cancelEdit}
                  onEditingTextChange={setEditingText}
                  onEditingAttachmentsChange={setEditingAttachments}
                  onCommitEdit={commitEdit}
                  onRecallMessage={onRecallMessage}
                  onRetryFailedMessage={onRetryFailedMessage}
                />
              );
            }

            return (
              <AssistantRow
                key={entry.id}
                entry={entry}
                idx={idx}
                isRunning={isRunning}
                pendingForm={pendingForm ?? null}
                speakingMessageId={speakingMessageId}
                loadingTtsMessageId={loadingTtsMessageId}
                onInspectDiff={onInspectDiff}
                onRegenerateMessage={onRegenerateMessage}
                onSpeakMessage={onSpeakMessage}
              />
            );
          })}

          {/* OpenCode question lives inside the conversation, not as a popup */}
          {pendingForm && (
            <div className="min-w-0">
              <FormBanner
                form={pendingForm}
                onReply={(formId, answer) => onReplyForm?.(formId, answer)}
                onCancel={(formId) => onCancelForm?.(formId)}
              />
            </div>
          )}
        </div>
      </div>
      {showJump && (
        <button
          type="button"
          onClick={jumpToBottom}
          aria-label="滚动到底部"
          className="absolute bottom-3 left-1/2 z-20 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface text-ink-muted shadow-lg transition-colors hover:text-ink cursor-pointer"
        >
          <ChevronDownIcon className="h-4 w-4" />
        </button>
      )}
    </div>
  );
}
