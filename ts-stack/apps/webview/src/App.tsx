/**
 * App.tsx — WKWebView render bundle root.
 *
 * Renders the bridge store's ChatMessage list with the SAME shared
 * components the Next.js Web workbench uses (@matrix-agent/markdown-renderer),
 * so typography and interaction stay identical across hosts. The scrolling
 * element lives in main.tsx (SmartScroller binds to it before React mounts).
 */

import {
  type ChatMessage,
  CollapsibleUserText,
  CopyButton,
  IconActionButton,
  isImageTool,
  isNativeHosted,
  ImageGenerationCard,
  type NativeBridgeHandle,
  notifyNativeReady,
  MarkdownBlock,
  PartsTimeline,
  PencilIcon,
  ReasoningBlock,
  RefreshIcon,
  ThinkingDots,
  type ToolLike,
  ToolCallRow,
  UndoIcon,
} from "@matrix-agent/markdown-renderer";
import { displayModelLabel } from "@matrix-agent/shared-types";
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

// Same quiet metadata formatting as the Web workbench (TranscriptView).

function formatClock(iso?: string, fallbackIso?: string): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function UsageBadge({ message }: { message: ChatMessage }) {
  const usage = (
    message as ChatMessage & {
      usage?: { promptTokens: number; completionTokens: number };
    }
  ).usage;
  if (!usage) return null;
  const total = usage.promptTokens + usage.completionTokens;
  if (total <= 0) return null;
  return <span className="font-mono text-[11px] text-ink-dim">· {total.toLocaleString()} tok</span>;
}

function PartsTurnRow({
  message,
  bridge,
}: {
  message: ChatMessage;
  bridge: NativeBridgeHandle;
}) {
  const parts = message.parts ?? [];
  const streaming = message.streamState === "streaming";
  const elapsedSec = message.elapsedSec ?? "";
  const startedAtMs = message.createdAt ? Date.parse(message.createdAt) || undefined : undefined;
  const hasText = parts.some((p) => p.kind === "text" && p.text.trim().length > 0);
  const hasVisible = parts.some(
    (p) => p.kind === "tool" || ((p.kind === "text" || p.kind === "reasoning") && p.text.trim().length > 0),
  );
  const showNoTextNote =
    !hasText &&
    !message.error &&
    !streaming &&
    !parts.some((part) => part.kind === "tool" && isImageTool(part));
  const hasImageTool = parts.some((part) => part.kind === "tool" && isImageTool(part));
  const copyText = hasImageTool
    ? ""
    : parts
    .filter((p) => p.kind === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n\n");
  return (
    <div className="group">
      <div className="min-w-0 flex-1">
        <PartsTimeline
          parts={parts}
          elapsedSec={elapsedSec}
          streaming={streaming}
          startedAtMs={startedAtMs}
          hideRunningQuestion={message.hideRunningQuestion ?? false}
        />
        {streaming && !hasVisible && (
          <ThinkingDots label="正在思考…" startedAtMs={startedAtMs} />
        )}
        {showNoTextNote && (
          <div className="mb-3 rounded-xl border border-border/70 bg-sidebar/60 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-ink-dim">
            {message.interrupted
              ? "本轮已中断，未生成文字回答。上方保留了思考过程与工具调用。"
              : "本轮未生成文字回答。上方保留了思考过程与工具调用。"}
          </div>
        )}
        {message.error && (
          <div className="mt-2 rounded-xl border border-crimson/35 bg-crimson/8 px-3.5 py-2.5 text-xs text-crimson">
            <span className="min-w-0 break-words leading-relaxed">
              <strong className="mr-1.5 font-semibold">生成失败</strong>
              <span className="font-mono">{message.error}</span>
            </span>
          </div>
        )}
        {!streaming && (
          <div className="mt-2.5 flex flex-col gap-1.5">
            {/* Actions first (most used), then quiet metadata — identical to
                the Web workbench row (复制 / 重做 / mode / model / time). */}
            <div className="flex flex-wrap items-center gap-1 opacity-(--action-row-rest-opacity) transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              {copyText.length > 0 && <CopyButton text={copyText} onCopy={bridge.ui.copyCode} />}
              <IconActionButton
                label="重做"
                onClick={() => bridge.ui.regenerate(message.turnId ?? message.id)}
              >
                <RefreshIcon className="h-3.5 w-3.5" />
              </IconActionButton>
              <span className="ml-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-dim">
                {message.mode && (
                  <span className={message.mode === "code" ? "text-amber" : "text-terracotta"}>
                    {message.mode === "code" ? "Code" : "Chat"}
                  </span>
                )}
                {message.modelId && <span>· {displayModelLabel(message.modelId)}</span>}
                {elapsedSec && <span>· {elapsedSec}</span>}
                <UsageBadge message={message} />
                {formatClock(message.completedAt ?? message.createdAt) && (
                  <span>· {formatClock(message.completedAt ?? message.createdAt)}</span>
                )}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// User turn — identical to the Web workbench UserRow: soft rounded bubble,
// hover-revealed action bar (编辑 / 复制 / 撤回) and the inline edit card.
// ---------------------------------------------------------------------------

interface UserRowProps {
  message: ChatMessage;
  bridge: NativeBridgeHandle;
  isRunning: boolean;
  isEditing: boolean;
  editingText: string;
  onStartEdit: (message: ChatMessage) => void;
  onCancelEdit: () => void;
  onEditingTextChange: (text: string) => void;
  onCommitEdit: (message: ChatMessage) => void;
}

function UserRow({
  message,
  bridge,
  isRunning,
  isEditing,
  editingText,
  onStartEdit,
  onCancelEdit,
  onEditingTextChange,
  onCommitEdit,
}: UserRowProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!isEditing) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
    el.setSelectionRange(editingText.length, editingText.length);
    // Fire once when the edit card mounts — NOT on every keystroke
    // (editingText changes would reset the caret on each keypress).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEditing, message.id]);

  if (isEditing) {
    return (
      <div className="flex justify-end">
        <div className="w-full max-w-[85%] rounded-2xl border border-terracotta/50 bg-surface p-3 shadow-sm ring-2 ring-terracotta/15">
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
                onCommitEdit(message);
              }
            }}
            className="max-h-64 w-full resize-none bg-transparent text-[15px] leading-relaxed text-ink focus:outline-none"
          />
          <div className="mt-2 flex items-center justify-between gap-2 border-t border-border/60 pt-1.5">
            <span className="text-[11px] text-ink-dim">修改后将重新生成此条及之后的回复</span>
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
                onClick={() => onCommitEdit(message)}
                className={
                  editingText.trim()
                    ? "cursor-pointer rounded-lg bg-terracotta px-3 py-1 text-xs font-medium text-terracotta-fg transition-colors hover:bg-terracotta-hover"
                    : "cursor-not-allowed rounded-lg bg-surface-hover px-3 py-1 text-xs font-medium text-ink-dim opacity-50"
                }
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
      <div className="max-w-[85%] rounded-2xl rounded-br-md bg-surface-hover px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words text-ink">
        <CollapsibleUserText text={message.content} />
      </div>
      <div className="flex items-center gap-0.5 pr-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <IconActionButton
          label="编辑"
          disabled={isRunning}
          onClick={() => onStartEdit(message)}
        >
          <PencilIcon className="h-3.5 w-3.5" />
        </IconActionButton>
        <CopyButton text={message.content} onCopy={bridge.ui.copyCode} />
        <IconActionButton label="撤回" onClick={() => bridge.ui.recallMessage(message.id)}>
          <UndoIcon className="h-3.5 w-3.5" />
        </IconActionButton>
      </div>
    </div>
  );
}

const MessageRow = memo(function MessageRow({
  message,
  bridge,
  isRunning,
  isEditing,
  editingText,
  onStartEdit,
  onCancelEdit,
  onEditingTextChange,
  onCommitEdit,
}: {
  message: ChatMessage;
  bridge: NativeBridgeHandle;
  isRunning: boolean;
  isEditing: boolean;
  editingText: string;
  onStartEdit: (message: ChatMessage) => void;
  onCancelEdit: () => void;
  onEditingTextChange: (text: string) => void;
  onCommitEdit: (message: ChatMessage) => void;
}) {
  const streaming = message.streamState === "streaming";

  if (message.role === "user") {
    return (
      <UserRow
        message={message}
        bridge={bridge}
        isRunning={isRunning}
        isEditing={isEditing}
        editingText={editingText}
        onStartEdit={onStartEdit}
        onCancelEdit={onCancelEdit}
        onEditingTextChange={onEditingTextChange}
        onCommitEdit={onCommitEdit}
      />
    );
  }

  if (message.role === "reasoning") {
    return (
      <ReasoningBlock
        text={message.content}
        streaming={streaming}
        elapsedSec=""
        startedAtMs={message.startedAt ? Date.parse(message.startedAt) || undefined : undefined}
        copy={bridge.ui.copyCode}
      />
    );
  }

  if (message.role === "tool") {
    const tool: ToolLike = {
      callId: message.id,
      toolName: message.toolName,
      args: message.args,
      status:
        message.toolStatus === "running"
          ? "running"
          : message.toolStatus === "failed"
            ? "error"
            : "done",
      result: message.result ?? (message.content || undefined),
      startedAtMs: message.startedAt ? Date.parse(message.startedAt) || undefined : undefined,
      completedAtMs: message.completedAt ? Date.parse(message.completedAt) || undefined : undefined,
    };
    // Image tools render the shared preview card — identical to the Web
    // workbench's legacy branch (TranscriptView's isImageTool check).
    if (isImageTool(tool)) {
      return <ImageGenerationCard tool={tool} />;
    }
    return <ToolCallRow tool={tool} />;
  }

  // Parts-based assistant turn: identical layout to the Web workbench
  // (full-width shared PartsTimeline with todo / question cards).
  if (message.role === "assistant" && message.parts && message.parts.length > 0) {
    return <PartsTurnRow message={message} bridge={bridge} />;
  }

  // assistant
  const reasoning = message.reasoning ?? "";
  const elapsedSec = message.elapsedSec ?? "";
  const turnStartedAtMs = message.createdAt
    ? Date.parse(message.createdAt) || undefined
    : undefined;
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {reasoning.trim().length > 0 && (
        <ReasoningBlock
          text={reasoning}
          streaming={streaming && message.content.length === 0}
          elapsedSec=""
          startedAtMs={turnStartedAtMs}
          copy={bridge.ui.copyCode}
        />
      )}
      {streaming && message.content.length === 0 && reasoning.trim().length === 0 && (
        <ThinkingDots label="正在思考…" startedAtMs={turnStartedAtMs} />
      )}
      {message.content.length > 0 && !message.hideText && (
        <MarkdownBlock text={message.content} streaming={streaming} className="mb-1" />
      )}
      {!streaming && message.content.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1 opacity-(--action-row-rest-opacity) transition-opacity group-hover:opacity-100 focus-within:opacity-100">
            <CopyButton text={message.content} onCopy={bridge.ui.copyCode} />
            {message.turnId && (
              <IconActionButton
                label="重做"
                onClick={() => bridge.ui.regenerate(message.turnId as string)}
              >
                <RefreshIcon className="h-3.5 w-3.5" />
              </IconActionButton>
            )}
            <span className="ml-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-dim">
              {message.mode && (
                <span className={message.mode === "code" ? "text-amber" : "text-terracotta"}>
                  {message.mode === "code" ? "Code" : "Chat"}
                </span>
              )}
              {message.modelId && <span>· {displayModelLabel(message.modelId)}</span>}
              {elapsedSec && <span>· {elapsedSec}</span>}
              <UsageBadge message={message} />
              {formatClock(message.completedAt ?? message.createdAt) && (
                <span>· {formatClock(message.completedAt ?? message.createdAt)}</span>
              )}
            </span>
          </div>
        </div>
      )}
      {!streaming && message.content.length === 0 && <UsageBadge message={message} />}
    </div>
  );
});

export function App({ bridge }: { bridge: NativeBridgeHandle }) {
  const { store, scroller } = bridge;
  const messages = useSyncExternalStore(store.subscribe, () => store.messages);
  // Mirrors the Web workbench's `isRunning`: the user-prompt 编辑 affordance
  // is disabled while any turn is generating.
  const isRunning = messages.some((m) => m.streamState === "streaming");

  // Inline edit state for the user-prompt action bar (编辑), scoped to the
  // single row being edited — same contract as TranscriptView.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const editingTextRef = useRef(editingText);
  editingTextRef.current = editingText;

  const startEdit = useCallback((message: ChatMessage) => {
    setEditingId(message.id);
    setEditingText(message.content);
  }, []);
  const cancelEdit = useCallback(() => {
    setEditingId(null);
    setEditingText("");
  }, []);
  const commitEdit = useCallback(
    (message: ChatMessage) => {
      const trimmed = editingTextRef.current.trim();
      if (!trimmed) return;
      setEditingId(null);
      setEditingText("");
      // Same semantics as the Web workbench's 保存并发送: truncate after this
      // turn and resend the edited prompt.
      bridge.ui.editMessage(message.id, trimmed);
    },
    [bridge],
  );

  // Live theme sync (Swift `setTheme` command) — the store already toggles
  // the `dark` class; mirror the resolved theme onto the bootstrap dataset.
  const theme = useSyncExternalStore(store.subscribe, () => store.theme);
  useEffect(() => {
    document.documentElement.dataset.bridgeTheme = theme;
  }, [theme]);

  // Report content height to the native layer whenever it changes (used when
  // an outer native scroll container drives scrolling).
  useEffect(() => {
    const el = scroller?.element;
    if (!el) return;
    const observer = new ResizeObserver(() => scroller?.reportHeight());
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [scroller]);

  // `ready` handshake — only after the first real paint, so Swift's buffered
  // `setMessages` snapshot lands on mounted components (cold-start race fix).
  useEffect(() => {
    store.markReady();
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      scroller?.scrollToBottom("auto");
      notifyNativeReady();
    };
    const raf = requestAnimationFrame(fire);
    // rAF can stall indefinitely while the window is occluded or the
    // surface is not yet drawable; without the handshake Swift buffers
    // every command forever. A one-shot timer guarantees delivery —
    // a duplicate `ready` is harmless (the flush is idempotent).
    const fallback = setTimeout(fire, 1500);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(fallback);
    };
  }, [store, scroller]);

  useEffect(() => {
    return () => {
      scroller?.dispose();
    };
  }, [scroller]);

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 px-4 py-6">
      {messages.length === 0 && (
        <div className="flex items-center justify-center py-24">
          <ThinkingDots label={isNativeHosted() ? "等待会话数据…" : "浏览器预览：无消息"} />
        </div>
      )}
      {messages.map((message) => (
        <MessageRow
          key={message.id}
          message={message}
          bridge={bridge}
          isRunning={isRunning}
          isEditing={editingId === message.id}
          editingText={editingId === message.id ? editingText : ""}
          onStartEdit={startEdit}
          onCancelEdit={cancelEdit}
          onEditingTextChange={setEditingText}
          onCommitEdit={commitEdit}
        />
      ))}
    </div>
  );
}
