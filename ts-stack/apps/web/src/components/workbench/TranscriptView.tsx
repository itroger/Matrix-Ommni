"use client";

import {
  CollapsibleUserText,
  CopyButton,
  IconActionButton,
  ImageGenerationCard,
  isImageTool,
  MarkdownBlock,
  PartsTimeline,
  ReasoningBlock,
  ThinkingDots,
  ToolCallRow,
} from "@matrix-agent/markdown-renderer";
import type {
  ChatAttachment,
  CodeDiffPayload,
  FormRequest,
  InteractionMode,
} from "@matrix-agent/shared-types";
import { displayModelLabel } from "@matrix-agent/shared-types";
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { WebTranscriptEntry } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import {
  ChatIcon,
  ChevronDownIcon,
  DiffIcon,
  MatrixLogoIcon,
  PencilIcon,
  RefreshIcon,
  StopIcon,
  UndoIcon,
  VolumeIcon,
} from "../icons.tsx";
import { FormBanner } from "./FormBanner.tsx";
import {
  friendlyToolLabel,
  isQuestionTool,
  isTodoTool,
  QuestionCard,
  TodoCard,
} from "./StructuredParts.tsx";

function formatClock(iso?: string, ms?: number): string {
  const date = ms ? new Date(ms) : iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function formatAttachmentSize(bytes = 0): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const SAFE_INLINE_IMAGE_MIME =
  /^image\/(png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|ico)$/i;

/**
 * Inline rendering of attachments uploaded with a user message: raster images
 * show as thumbnails, everything else (including SVG, which can carry scripts)
 * renders as a non-inline file chip. Mirrors the Composer's attachment bar.
 */
function UserAttachmentList({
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
      {diffs.map((diff, diffIndex) => (
        <button
          key={`${entryId}-${diff.filePath}-${diffIndex}`}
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
const SystemRow = memo(function SystemRow({ entry }: { entry: WebTranscriptEntry }) {
  return (
    <div className="flex items-center justify-center gap-3 py-1 font-mono text-[11px] text-ink-dim">
      <span className="h-px flex-1 bg-border/60" />
      <span>{entry.content}</span>
      <span className="h-px flex-1 bg-border/60" />
    </div>
  );
});

interface UserRowProps {
  entry: WebTranscriptEntry;
  isRunning: boolean;
  onStartEdit: (idx: number, content: string) => void;
  onRecallMessage: (idx: number) => void;
}

const UserRow = memo(function UserRow({
  entry,
  idx,
  isRunning,
  onStartEdit,
  onRecallMessage,
}: UserRowProps & { idx: number }) {
  const attachments = entry.attachments ?? [];
  return (
    <div className="group flex flex-col items-end gap-1">
      {entry.content.trim().length > 0 && (
        <div className="max-w-[92%] rounded-2xl sm:max-w-[85%] rounded-br-md bg-surface-hover px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words text-ink">
          <CollapsibleUserText text={entry.content} />
        </div>
      )}
      {attachments.length > 0 && (
        <UserAttachmentList attachments={attachments} entryId={entry.id} />
      )}
      <div className="flex items-center gap-0.5 pr-1 opacity-100 transition-opacity md:opacity-0 md:group-hover:opacity-100 focus-within:opacity-100">
        <IconActionButton label="编辑" disabled={isRunning} onClick={() => onStartEdit(idx, entry.content)}>
          <PencilIcon className="h-3.5 w-3.5" />
        </IconActionButton>
        <CopyButton text={entry.content} />
        <IconActionButton label="撤回" onClick={() => onRecallMessage(idx)}>
          <UndoIcon className="h-3.5 w-3.5" />
        </IconActionButton>
      </div>
    </div>
  );
});

interface AssistantRowProps {
  entry: WebTranscriptEntry;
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
  const elapsedSec =
    entry.startedAtMs && entry.completedAtMs
      ? `${Math.max(0.1, (entry.completedAtMs - entry.startedAtMs) / 1000).toFixed(1)}s`
      : "";
  const hasAuthoritativeParts = entry.parts.length > 0;
  const hasImageTool =
    entry.parts.some((part) => part.kind === "tool" && isImageTool(part)) ||
    entry.tools.some((tool) => isImageTool(tool));
  const hasTextPart = entry.parts.some(
    (part) => part.kind === "text" && part.text.trim().length > 0,
  );
  const showNoTextNote =
    hasAuthoritativeParts &&
    !hasTextPart &&
    !entry.error &&
    !entry.streaming &&
    !entry.parts.some((part) => part.kind === "tool" && isImageTool(part));
  const copyText = hasImageTool
    ? ""
    : entry.content ||
    entry.parts
      .filter((part) => part.kind === "text")
      .map((part) => (part as { text: string }).text)
      .join("\n\n");

  // Claude-Style Editorial Assistant Turn
  return (
    <div className="group">
      <div className="min-w-0 flex-1">
        {hasAuthoritativeParts ? (
          <>
            <PartsTimeline
              parts={entry.parts}
              elapsedSec={elapsedSec}
              streaming={entry.streaming}
              startedAtMs={entry.startedAtMs}
              hideRunningQuestion={Boolean(pendingForm)}
            />
            {entry.streaming &&
              !entry.parts.some(
                (part) =>
                  (part.kind === "text" || part.kind === "reasoning") &&
                  part.text.trim().length > 0,
              ) &&
              !entry.parts.some((part) => part.kind === "tool") && (
                <ThinkingDots label="正在思考…" startedAtMs={entry.startedAtMs} />
              )}
            <DiffChips diffs={entry.diffs} entryId={entry.id} onInspectDiff={onInspectDiff} />
            {showNoTextNote && (
              <div className="mb-3 rounded-xl border border-border/70 bg-sidebar/60 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-ink-dim">
                {entry.interrupted
                  ? "本轮已中断，未生成文字回答。上方保留了思考过程与工具调用。"
                  : "本轮未生成文字回答。上方保留了思考过程与工具调用。"}
              </div>
            )}
          </>
        ) : (
          <>
            {entry.reasoning && entry.reasoning.trim().length > 0 && (
              <ReasoningBlock
                text={entry.reasoning}
                streaming={
                  entry.streaming &&
                  entry.content.length === 0 &&
                  entry.tools.length === 0 &&
                  entry.diffs.length === 0
                }
                elapsedSec={elapsedSec}
                startedAtMs={entry.startedAtMs}
              />
            )}

            {entry.tools.map((tool) =>
              isTodoTool(tool.toolName) ? (
                <TodoCard key={tool.callId} part={tool} />
              ) : isQuestionTool(tool.toolName) ? (
                pendingForm && tool.status === "running" ? null : (
                  <QuestionCard key={tool.callId} part={tool} />
                )
              ) : isImageTool(tool) ? (
                <ImageGenerationCard key={tool.callId} tool={tool} />
              ) : (
                <ToolCallRow key={tool.callId} tool={tool} toolLabel={friendlyToolLabel} />
              ),
            )}

            <DiffChips diffs={entry.diffs} entryId={entry.id} onInspectDiff={onInspectDiff} />

            {entry.streaming &&
              entry.content.length === 0 &&
              !(entry.reasoning && entry.reasoning.trim().length > 0) &&
              entry.tools.length === 0 &&
              entry.diffs.length === 0 && (
                <ThinkingDots label="正在思考…" startedAtMs={entry.startedAtMs} />
              )}

            {!hasImageTool && entry.content.length > 0 && (
              <MarkdownBlock text={entry.content} streaming={entry.streaming} />
            )}
          </>
        )}

        {entry.error && (
          <div className="mt-2 flex items-start justify-between gap-3 rounded-xl border border-crimson/35 bg-crimson/8 px-3.5 py-2.5 text-xs text-crimson">
            <span className="min-w-0 break-words leading-relaxed">
              <strong className="mr-1.5 font-semibold">生成失败</strong>
              <span className="font-mono">{entry.error}</span>
            </span>
            {!isRunning && (
              <button
                type="button"
                onClick={() => onRegenerateMessage(idx)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-crimson/35 px-2 py-0.5 font-medium hover:bg-crimson/12 cursor-pointer"
              >
                <RefreshIcon className="h-3 w-3" />
                重试
              </button>
            )}
          </div>
        )}

        {!entry.streaming && (
          <div className="mt-2.5 flex flex-col gap-1.5">
            {/* Actions first (most used), then quiet metadata */}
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
              <IconActionButton
                label="重做"
                disabled={isRunning}
                onClick={() => onRegenerateMessage(idx)}
              >
                <RefreshIcon className="h-3.5 w-3.5" />
              </IconActionButton>
              <span className="ml-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-dim">
                <span className={entry.mode === "code" ? "text-amber" : "text-terracotta"}>
                  {entry.mode === "code" ? "Code" : "Chat"}
                </span>
                {entry.modelId && <span>· {displayModelLabel(entry.modelId)}</span>}
                {elapsedSec && <span>· {elapsedSec}</span>}
                {entry.usage &&
                  entry.usage.promptTokens + entry.usage.completionTokens > 0 && (
                    <span>
                      · {(entry.usage.promptTokens + entry.usage.completionTokens).toLocaleString()} tok
                    </span>
                  )}
                <span>· {formatClock(entry.createdAt, entry.completedAtMs)}</span>
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});

export interface TranscriptViewProps {
  entries: WebTranscriptEntry[];
  mode: InteractionMode;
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
  onEditAndResend: (index: number, content: string) => void;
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
  mode,
  isRunning = false,
  heroComposer,
  pendingForm,
  onReplyForm,
  onCancelForm,
  onQuickPrompt,
  onInspectDiff,
  onRecallMessage,
  onRegenerateMessage,
  onEditAndResend,
  speakingMessageId,
  loadingTtsMessageId,
  onSpeakMessage,
}: TranscriptViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  const lastUserIdRef = useRef<string | undefined>(undefined);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Stable identities: these are passed into memoized rows, so they must not
  // change on every TranscriptView render (which happens per SSE token).
  const startEdit = useCallback((idx: number, content: string) => {
    setEditingIndex(idx);
    setEditingText(content);
    requestAnimationFrame(() => {
      const el = editTextareaRef.current;
      if (!el) return;
      el.focus();
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
      el.setSelectionRange(content.length, content.length);
    });
  }, []);

  const commitEdit = useCallback(
    (idx: number) => {
      const trimmed = editingText.trim();
      if (!trimmed) return;
      setEditingIndex(null);
      setEditingText("");
      onEditAndResend(idx, trimmed);
    },
    [editingText, onEditAndResend],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Always jump to the bottom when the user sends a new message.
    const lastUser = [...entries].reverse().find((e) => e.role === "user");
    const userJustSent = lastUser && lastUser.id !== lastUserIdRef.current;
    lastUserIdRef.current = lastUser?.id;
    // Otherwise only follow the stream when the user is already near the bottom,
    // and use instant scrolling while tokens arrive (smooth per token is jank).
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
    if (!nearBottom && !userJustSent) return;
    const streaming = entries[entries.length - 1]?.streaming ?? false;
    el.scrollTo({ top: el.scrollHeight, behavior: streaming ? "auto" : "smooth" });
  }, [entries, pendingForm?.id]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 320);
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
                {mode === "code" ? "准备好开始编码了吗？" : "今天想聊点什么？"}
              </h1>
            </div>
            <p className="mt-2 text-sm text-ink-dim">
              {mode === "code"
                ? "Code 模式 · 连接工作区检索、OpenCode 工具链与 Monaco Diff 审查"
                : "Chat 模式 · 本地 Apple Silicon MLX 与云端网关统一路由"}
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
            const isEditing = editingIndex === idx;
            if (isEditing) {
              return (
                <div key={entry.id} className="flex justify-end">
                  <div className="w-full max-w-[92%] rounded-2xl sm:max-w-[85%] border border-terracotta/50 bg-surface p-3 shadow-sm ring-2 ring-terracotta/15">
                    <textarea
                      ref={editTextareaRef}
                      rows={2}
                      value={editingText}
                      onChange={(e) => {
                        setEditingText(e.target.value);
                        e.target.style.height = "auto";
                        e.target.style.height = `${Math.min(e.target.scrollHeight, 260)}px`;
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingIndex(null);
                          return;
                        }
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          commitEdit(idx);
                        }
                      }}
                      className="max-h-64 w-full resize-none bg-transparent text-[15px] leading-relaxed text-ink focus:outline-none"
                    />
                    <div className="mt-2 flex items-center justify-between gap-2 pt-1.5 border-t border-border/60">
                      <span className="text-[11px] text-ink-dim">
                        修改后将重新生成此条及之后的回复
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingIndex(null)}
                          className="rounded-lg border border-border px-2.5 py-1 text-xs text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={!editingText.trim()}
                          onClick={() => commitEdit(idx)}
                          className={cn(
                            "rounded-lg px-3 py-1 text-xs font-medium transition-colors",
                            editingText.trim()
                              ? "bg-terracotta text-terracotta-fg hover:bg-terracotta-hover cursor-pointer"
                              : "bg-surface-hover text-ink-dim opacity-50 cursor-not-allowed",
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
              <UserRow
                key={entry.id}
                entry={entry}
                idx={idx}
                isRunning={isRunning}
                onStartEdit={startEdit}
                onRecallMessage={onRecallMessage}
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
          <div className="flex gap-2.5 sm:gap-3.5">
            <div className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center text-amber">
              <ChatIcon className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <FormBanner
                form={pendingForm}
                onReply={(formId, answer) => onReplyForm?.(formId, answer)}
                onCancel={(formId) => onCancelForm?.(formId)}
              />
            </div>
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
