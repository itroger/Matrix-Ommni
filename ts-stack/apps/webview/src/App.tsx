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
  isNativeHosted,
  type NativeBridgeHandle,
  notifyNativeReady,
  MarkdownBlock,
  MatrixLogoIcon,
  PartsTimeline,
  ReasoningBlock,
  RefreshIcon,
  ThinkingDots,
  type ToolLike,
  ToolCallRow,
} from "@matrix-agent/markdown-renderer";
import { useEffect, useSyncExternalStore } from "react";

// Same quiet metadata formatting as the Web workbench (TranscriptView).

function formatClock(iso?: string, fallbackIso?: string): string {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function shortModel(modelId?: string): string {
  if (!modelId) return "";
  const parts = modelId.split("/");
  return parts[parts.length - 1] ?? modelId;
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
  const hasText = parts.some((p) => p.kind === "text" && p.text.trim().length > 0);
  const hasVisible = parts.some(
    (p) => p.kind === "tool" || ((p.kind === "text" || p.kind === "reasoning") && p.text.trim().length > 0),
  );
  const showNoTextNote = !hasText && !message.error && !streaming;
  const copyText = parts
    .filter((p) => p.kind === "text")
    .map((p) => (p as { text: string }).text)
    .join("\n\n");
  return (
    <div className="group flex gap-3.5">
      <div className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center text-ink">
        <MatrixLogoIcon className="h-5 w-5" />
      </div>
      <div className="min-w-0 flex-1">
        <PartsTimeline
          parts={parts}
          elapsedSec={elapsedSec}
          streaming={streaming}
          hideRunningQuestion={message.hideRunningQuestion ?? false}
        />
        {streaming && !hasVisible && <ThinkingDots label="正在思考…" />}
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
            <div className="flex flex-wrap items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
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
                {message.modelId && <span>· {shortModel(message.modelId)}</span>}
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

function MessageRow({
  message,
  bridge,
}: {
  message: ChatMessage;
  bridge: NativeBridgeHandle;
}) {
  const streaming = message.streamState === "streaming";

  if (message.role === "user") {
    return (
      <div className="flex flex-col items-end gap-1">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-surface-hover px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words text-ink">
          <CollapsibleUserText text={message.content} />
        </div>
        <CopyButton text={message.content} onCopy={bridge.ui.copyCode} />
      </div>
    );
  }

  if (message.role === "reasoning") {
    return (
      <ReasoningBlock
        text={message.content}
        streaming={streaming}
        elapsedSec=""
        copy={bridge.ui.copyCode}
      />
    );
  }

  if (message.role === "tool") {
    const tool: ToolLike = {
      toolName: message.toolName,
      status:
        message.toolStatus === "running"
          ? "running"
          : message.toolStatus === "failed"
            ? "error"
            : "done",
      result: message.content || undefined,
    };
    return <ToolCallRow tool={tool} />;
  }

  // Parts-based assistant turn: identical layout to the Web workbench
  // (logo column + shared PartsTimeline with todo / question cards).
  if (message.role === "assistant" && message.parts && message.parts.length > 0) {
    return <PartsTurnRow message={message} bridge={bridge} />;
  }

  // assistant
  const reasoning = message.reasoning ?? "";
  const elapsedSec = message.elapsedSec ?? "";
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      {reasoning.trim().length > 0 && (
        <ReasoningBlock
          text={reasoning}
          streaming={streaming && message.content.length === 0}
          elapsedSec=""
          copy={bridge.ui.copyCode}
        />
      )}
      {streaming && message.content.length === 0 && reasoning.trim().length === 0 && (
        <ThinkingDots label="正在思考…" />
      )}
      {message.content.length > 0 && (
        <MarkdownBlock text={message.content} streaming={streaming} className="mb-1" />
      )}
      {!streaming && message.content.length > 0 && (
        <div className="mt-2.5 flex flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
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
              {message.modelId && <span>· {shortModel(message.modelId)}</span>}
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
}

export function App({ bridge }: { bridge: NativeBridgeHandle }) {
  const { store, scroller } = bridge;
  const messages = useSyncExternalStore(store.subscribe, () => store.messages);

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

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 px-4 py-6">
      {messages.length === 0 && (
        <div className="flex items-center justify-center py-24">
          <ThinkingDots label={isNativeHosted() ? "等待会话数据…" : "浏览器预览：无消息"} />
        </div>
      )}
      {messages.map((message) => (
        <MessageRow key={message.id} message={message} bridge={bridge} />
      ))}
    </div>
  );
}
