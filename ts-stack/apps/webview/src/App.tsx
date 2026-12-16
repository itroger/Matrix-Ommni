/**
 * App.tsx — WKWebView render bundle root.
 *
 * Renders the bridge store's ChatMessage list with the SAME shared
 * components the Vite + React Web workbench uses (@matrix-agent/markdown-renderer),
 * so typography and interaction stay identical across hosts. The scrolling
 * element lives in main.tsx (SmartScroller binds to it before React mounts).
 */

import {
  AssistantTurnRow,
  type ChatMessage,
  CopyButton,
  IconActionButton,
  isImageTool,
  isNativeHosted,
  type NativeBridgeHandle,
  notifyNativeReady,
  RefreshIcon,
  ThinkingDots,
  UserTurnRow,
} from "@matrix-agent/markdown-renderer";
import { displayModelLabel, formatClock } from "@matrix-agent/shared-types";
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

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
  const hasImageTool = parts.some((part) => part.kind === "tool" && isImageTool(part));
  const copyText = hasImageTool
    ? ""
    : parts
        .filter((p) => p.kind === "text")
        .map((p) => (p as { text: string }).text)
        .join("\n\n");
  const clock = formatClock(message.completedAt ?? message.createdAt);

  const actions = (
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
        {clock && <span>· {clock}</span>}
      </span>
    </div>
  );

  return (
    <AssistantTurnRow
      parts={parts}
      elapsedSec={elapsedSec}
      streaming={streaming}
      startedAtMs={startedAtMs}
      error={message.error}
      interrupted={message.interrupted}
      hideRunningQuestion={message.hideRunningQuestion ?? false}
      actions={actions}
    />
  );
}

// ---------------------------------------------------------------------------
// User turn — shared with the Web workbench (`UserTurnRow`): soft rounded
// bubble, hover-revealed action bar (编辑 / 复制 / 撤回) and inline edit card.
// ---------------------------------------------------------------------------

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
  if (message.role === "user") {
    return (
      <UserTurnRow
        content={message.content}
        entryId={message.id}
        isRunning={isRunning}
        isEditing={isEditing}
        editingText={editingText}
        onStartEdit={() => onStartEdit(message)}
        onCancelEdit={onCancelEdit}
        onEditingTextChange={onEditingTextChange}
        onCommitEdit={() => onCommitEdit(message)}
        onRecall={() => bridge.ui.recallMessage(message.id)}
        onCopy={bridge.ui.copyCode}
        failed={message.failed === true}
        error={message.error}
        onRetry={() => bridge.ui.retryMessage(message.id)}
        retryDisabled={isRunning}
        bubbleClassName="max-w-[85%] rounded-2xl"
      />
    );
  }

  // Assistant turns are always parts-based: one row renders the full ordered
  // PartsTimeline (todo / question cards, activity folding, thinking dots).
  return <PartsTurnRow message={message} bridge={bridge} />;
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
