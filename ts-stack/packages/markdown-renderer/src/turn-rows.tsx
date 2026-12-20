import type { ChatAttachment, RunPhase, TranscriptPart } from "@matrix-agent/shared-types";
import { type ChangeEvent, memo, type ReactNode, useEffect, useRef, useState } from "react";
import {
  collectChatAttachments,
  formatAttachmentSize,
  isImageAttachment,
  MAX_CHAT_ATTACHMENTS,
} from "./attachments.ts";
import {
  CollapsibleUserText,
  CopyButton,
  cn,
  IconActionButton,
  ThinkingDots,
} from "./components.tsx";
import { PencilIcon, PlusIcon, RefreshIcon, UndoIcon, XIcon } from "./icons.tsx";
import { isImageTool } from "./image-card.tsx";
import { PartsTimeline } from "./parts-timeline.tsx";

const SAFE_INLINE_IMAGE_MIME =
  /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|ico)$/i;

/**
 * Attachments uploaded with a user message: raster images show as thumbnails,
 * everything else (including SVG, which can carry scripts) renders as a
 * non-inline file chip.
 */
export function UserAttachmentList({
  attachments,
  entryId,
}: {
  attachments: ChatAttachment[];
  entryId: string;
}) {
  return (
    <div className="flex max-w-[92%] flex-wrap justify-end gap-2 sm:max-w-[85%]">
      {attachments.map((attachment, index) =>
        SAFE_INLINE_IMAGE_MIME.test(attachment.mime.trim()) ? (
          <a
            // biome-ignore lint/suspicious/noArrayIndexKey: attachments are rendered in stable order
            key={`${entryId}-att-${index}`}
            href={`data:${attachment.mime};base64,${attachment.data}`}
            target="_blank"
            rel="noreferrer"
            title={attachment.name}
            className="block overflow-hidden rounded-xl border border-border transition-opacity hover:opacity-90"
          >
            <img
              src={`data:${attachment.mime};base64,${attachment.data}`}
              alt={attachment.name}
              className="max-h-44 max-w-[220px] object-cover"
            />
          </a>
        ) : (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: attachments are rendered in stable order
            key={`${entryId}-att-${index}`}
            title={attachment.name}
            className="flex h-11 max-w-full items-center gap-2 rounded-xl border border-border bg-sidebar/70 px-3 py-1.5 text-ink-muted sm:max-w-[220px]"
          >
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-surface font-mono text-[9px] font-semibold uppercase text-ink-dim">
              {attachment.name.split(".").pop()?.slice(0, 4) || "file"}
            </span>
            <span className="min-w-0">
              <span className="block truncate text-xs text-ink">{attachment.name}</span>
              <span className="block font-mono text-[10px] text-ink-dim">
                {formatAttachmentSize(attachment.size)}
              </span>
            </span>
          </div>
        ),
      )}
    </div>
  );
}

/**
 * Attachment chips in the inline user-prompt edit card. Existing files/images
 * can be deleted; new ones are added from the footer "+" control.
 */
export function UserAttachmentEditor({
  attachments,
  onChange,
  error,
}: {
  attachments: ChatAttachment[];
  onChange?: (attachments: ChatAttachment[]) => void;
  error?: string | null;
}) {
  if (!onChange && attachments.length === 0 && !error) return null;

  return (
    <div className="mb-2.5 space-y-1.5">
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {attachments.map((attachment, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: editable attachments keep stable slot order
              key={`${index}-${attachment.name}`}
              title={attachment.name}
              className="flex h-12 min-w-0 max-w-full items-center gap-2 rounded-xl border border-border bg-sidebar/70 py-1 pr-1 pl-1 text-ink-muted sm:max-w-[260px]"
            >
              {isImageAttachment(attachment) ? (
                <img
                  src={`data:${attachment.mime};base64,${attachment.data}`}
                  alt={attachment.name}
                  className="h-10 w-10 shrink-0 rounded-lg object-cover"
                />
              ) : (
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-surface font-mono text-[9px] font-semibold uppercase text-ink-dim">
                  {attachment.name.split(".").pop()?.slice(0, 4) || "file"}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs text-ink">{attachment.name}</span>
                <span className="block font-mono text-[10px] text-ink-dim">
                  {formatAttachmentSize(attachment.size)}
                </span>
              </span>
              {onChange && (
                <button
                  type="button"
                  onClick={() => {
                    onChange(attachments.filter((_, itemIndex) => itemIndex !== index));
                  }}
                  aria-label={`删除附件 ${attachment.name}`}
                  title="删除附件"
                  className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-surface-hover hover:text-crimson"
                >
                  <XIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {error && <span className="block text-[11px] text-crimson">{error}</span>}
    </div>
  );
}

export interface UserTurnRowProps {
  content: string;
  /** Stable id used to key attachment thumbnails. */
  entryId: string;
  attachments?: ChatAttachment[];
  isRunning: boolean;
  isEditing: boolean;
  editingText: string;
  /** Attachments shown in the edit card; defaults to the saved attachments. */
  editingAttachments?: ChatAttachment[];
  onEditingAttachmentsChange?: (attachments: ChatAttachment[]) => void;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onEditingTextChange: (text: string) => void;
  onCommitEdit: () => void;
  onRecall: () => void;
  /** True when sending this user message failed and it can be retried. */
  failed?: boolean;
  /** Failure reason shown under a failed user message. */
  error?: string;
  /** Retry the same failed message with its original idempotency key. */
  onRetry?: () => void;
  retryDisabled?: boolean;
  /** Host clipboard hook; falls back to the Web Clipboard API. */
  onCopy?: (text: string) => void;
  /** Override the bubble/edit-card max width (host-specific). */
  bubbleClassName?: string;
}

/**
 * Shared user turn with the inline edit card and action bar (edit / copy /
 * recall). Used by both the Web workbench and the WKWebView bundle.
 */
export const UserTurnRow = memo(function UserTurnRow({
  content,
  entryId,
  attachments = [],
  isRunning,
  isEditing,
  editingText,
  editingAttachments,
  onEditingAttachmentsChange,
  onStartEdit,
  onCancelEdit,
  onEditingTextChange,
  onCommitEdit,
  onRecall,
  failed = false,
  error,
  onRetry,
  retryDisabled = false,
  onCopy,
  bubbleClassName = "max-w-[92%] rounded-2xl sm:max-w-[85%]",
}: UserTurnRowProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const addAttachmentInputRef = useRef<HTMLInputElement | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const editingTextLengthRef = useRef(editingText.length);
  editingTextLengthRef.current = editingText.length;
  const focusedEntryIdRef = useRef<string | null>(null);
  const currentEditingAttachments = editingAttachments ?? attachments;

  const handleAddAttachmentFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = e.currentTarget.files ? Array.from(e.currentTarget.files) : [];
    e.currentTarget.value = "";
    if (!onEditingAttachmentsChange || files.length === 0) return;
    setAttachmentError(null);
    const { accepted, error } = await collectChatAttachments(files, currentEditingAttachments);
    if (error) setAttachmentError(error);
    if (accepted.length > 0) {
      onEditingAttachmentsChange(
        [...currentEditingAttachments, ...accepted].slice(0, MAX_CHAT_ATTACHMENTS),
      );
    }
  };

  useEffect(() => {
    if (!isEditing) {
      focusedEntryIdRef.current = null;
      setAttachmentError(null);
      return;
    }
    const el = textareaRef.current;
    if (!el) return;
    // Fire when the edit card opens or switches entries — NOT on every keystroke
    // (that would reset the caret on each keypress).
    if (focusedEntryIdRef.current === entryId) return;
    focusedEntryIdRef.current = entryId;
    el.focus();
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
    const cursor = editingTextLengthRef.current;
    el.setSelectionRange(cursor, cursor);
  }, [isEditing, entryId]);

  if (isEditing) {
    return (
      <div className="flex justify-end">
        <div
          className={cn(
            "w-full rounded-2xl border border-terracotta/50 bg-surface p-3 shadow-sm ring-2 ring-terracotta/15",
            bubbleClassName,
          )}
        >
          <UserAttachmentEditor
            attachments={currentEditingAttachments}
            onChange={onEditingAttachmentsChange}
            error={attachmentError}
          />
          <textarea
            ref={textareaRef}
            rows={2}
            value={editingText}
            onChange={(e) => {
              onEditingTextChange(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${Math.min(e.target.scrollHeight, 260)}px`;
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onCancelEdit();
                return;
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onCommitEdit();
              }
            }}
            className="max-h-64 w-full resize-none bg-transparent text-[15px] leading-relaxed text-ink focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-1.5">
            <div className="flex min-w-0 items-center gap-1">
              {onEditingAttachmentsChange && (
                <>
                  <button
                    type="button"
                    onClick={() => addAttachmentInputRef.current?.click()}
                    aria-label="新增附件"
                    title="新增文件或图片"
                    className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
                  >
                    <PlusIcon className="h-3.5 w-3.5" />
                  </button>
                  <input
                    ref={addAttachmentInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => void handleAddAttachmentFiles(e)}
                  />
                </>
              )}
              <span className="truncate text-[11px] text-ink-dim">
                修改后将重新生成此条及之后的回复
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onCancelEdit}
                className="cursor-pointer rounded-lg border border-border px-2.5 py-1 text-xs text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink"
              >
                取消
              </button>
              <button
                type="button"
                disabled={!editingText.trim()}
                onClick={onCommitEdit}
                className={cn(
                  "rounded-lg px-3 py-1 text-xs font-medium transition-colors",
                  editingText.trim()
                    ? "cursor-pointer bg-terracotta text-terracotta-fg hover:bg-terracotta-hover"
                    : "cursor-not-allowed bg-surface-hover text-ink-dim opacity-50",
                )}
              >
                保存并发送
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="group flex flex-col items-end gap-1">
      {attachments.length > 0 && <UserAttachmentList attachments={attachments} entryId={entryId} />}
      {content.trim().length > 0 && (
        <div
          className={cn(
            "rounded-br-md px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words",
            failed ? "border border-crimson/40 bg-crimson/8 text-ink" : "bg-surface-hover text-ink",
            bubbleClassName,
          )}
        >
          <CollapsibleUserText text={content} />
        </div>
      )}
      {failed && (
        <div className="flex max-w-[92%] items-center justify-end gap-2 rounded-lg border border-crimson/30 bg-crimson/8 px-2.5 py-1.5 text-xs text-crimson sm:max-w-[85%]">
          <span className="min-w-0 break-words">
            <strong className="mr-1 font-semibold">发送失败</strong>
            {error && <span className="font-mono">{error}</span>}
          </span>
          {onRetry && (
            <button
              type="button"
              disabled={retryDisabled}
              onClick={onRetry}
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-crimson/35 px-2 py-0.5 font-medium hover:bg-crimson/12 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <RefreshIcon className="h-3 w-3" />
              重试
            </button>
          )}
        </div>
      )}
      {!failed && (
        <div className="flex items-center gap-0.5 pr-1 opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100 focus-within:opacity-100">
          <IconActionButton label="编辑" disabled={isRunning} onClick={onStartEdit}>
            <PencilIcon className="h-3.5 w-3.5" />
          </IconActionButton>
          <CopyButton text={content} {...(onCopy ? { onCopy } : {})} />
          <IconActionButton label="撤回" onClick={onRecall}>
            <UndoIcon className="h-3.5 w-3.5" />
          </IconActionButton>
        </div>
      )}
    </div>
  );
});

export interface AssistantTurnRowProps {
  parts: TranscriptPart[];
  elapsedSec: string;
  streaming: boolean;
  startedAtMs?: number;
  phase?: RunPhase;
  phaseStartedAt?: string;
  activeToolName?: string;
  error?: string;
  interrupted?: boolean;
  hideRunningQuestion?: boolean;
  /** Host-specific content rendered above the error banner (e.g. diff chips). */
  extra?: ReactNode;
  /** Host-specific action bar + quiet metadata. */
  actions?: ReactNode;
  /** Shows a "重试" button inside the error banner when provided. */
  onRetry?: () => void;
  retryDisabled?: boolean;
}

/**
 * Shared assistant turn: ordered PartsTimeline, thinking indicator, empty-turn
 * note, error banner and action row. Hosts inject diff chips and actions.
 */
export const AssistantTurnRow = memo(function AssistantTurnRow({
  parts,
  elapsedSec,
  streaming,
  startedAtMs,
  phase,
  phaseStartedAt,
  activeToolName,
  error,
  interrupted,
  hideRunningQuestion = false,
  extra,
  actions,
  onRetry,
  retryDisabled,
}: AssistantTurnRowProps) {
  const hasImageTool = parts.some((part) => part.kind === "tool" && isImageTool(part));
  const hasTextPart = parts.some((part) => part.kind === "text" && part.text.trim().length > 0);
  const hasVisiblePart = parts.some(
    (part) =>
      part.kind === "tool" ||
      ((part.kind === "text" || part.kind === "reasoning") && part.text.trim().length > 0),
  );
  const showNoTextNote = !hasTextPart && !error && !streaming && !hasImageTool;

  return (
    <div className="group">
      <div className="min-w-0 flex-1">
        <PartsTimeline
          parts={parts}
          elapsedSec={elapsedSec}
          streaming={streaming}
          startedAtMs={startedAtMs}
          hideRunningQuestion={hideRunningQuestion}
          phase={phase}
          phaseStartedAt={phaseStartedAt}
          activeToolName={activeToolName}
        />
        {streaming && !hasVisiblePart && (
          <ThinkingDots label="正在思考…" startedAtMs={startedAtMs} />
        )}
        {extra}
        {showNoTextNote && (
          <div className="mb-3 rounded-xl border border-border/70 bg-sidebar/60 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-ink-dim">
            {interrupted
              ? "本轮已中断，未生成文字回答。上方保留了思考过程与工具调用。"
              : "本轮未生成文字回答。上方保留了思考过程与工具调用。"}
          </div>
        )}
        {error && (
          <div className="mt-2 flex items-start justify-between gap-3 rounded-xl border border-crimson/35 bg-crimson/8 px-3.5 py-2.5 text-xs text-crimson">
            <span className="min-w-0 break-words leading-relaxed">
              <strong className="mr-1.5 font-semibold">生成失败</strong>
              <span className="font-mono">{error}</span>
            </span>
            {onRetry && (
              <button
                type="button"
                disabled={retryDisabled}
                onClick={onRetry}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-crimson/35 px-2 py-0.5 font-medium hover:bg-crimson/12 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <RefreshIcon className="h-3 w-3" />
                重试
              </button>
            )}
          </div>
        )}
        {!streaming && actions && <div className="mt-2.5 flex flex-col gap-1.5">{actions}</div>}
      </div>
    </div>
  );
});
