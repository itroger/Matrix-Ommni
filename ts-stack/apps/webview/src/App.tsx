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
  isNativeHosted,
  type NativeBridgeHandle,
  notifyNativeReady,
  MarkdownBlock,
  ReasoningBlock,
  ThinkingDots,
  type ToolLike,
  ToolCallRow,
} from "@matrix-agent/markdown-renderer";
import { useEffect, useSyncExternalStore } from "react";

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

  // assistant
  const reasoning = message.reasoning ?? "";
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
      {!streaming && <UsageBadge message={message} />}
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
