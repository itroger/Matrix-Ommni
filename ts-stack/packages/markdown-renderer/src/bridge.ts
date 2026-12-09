/**
 * bridge.ts
 *
 * Front-end half of the Matrix-AI Markdown WebView pipeline.
 *
 * Architecture
 * -------------
 * - The native shell (Swift `MarkdownWebBridge`) owns a SINGLE resident
 *   WKWebView for the whole conversation surface and pushes commands here
 *   via `window.NativeBridge.dispatch(commandJson)`.
 * - We push events back through `webkit.messageHandlers.bridge.postMessage`,
 *   starting with `ready` once the React tree is mounted (this resolves the
 *   cold-start race: Swift buffers all commands until `ready` arrives).
 * - The wire protocol is versioned (`v: 1`) and mirrored 1:1 by the Swift
 *   `Codable` structs in `MarkdownWebBridge.swift`. Change both sides
 *   together.
 */

import type { ChatMessage, NativeCommand, NativeEventMap, NativeTheme, StreamTarget, TokenUsage } from "./wire.ts";

// ---------------------------------------------------------------------------
// Event plumbing (JS → Swift)
// ---------------------------------------------------------------------------

export const isNativeHosted = (): boolean =>
  typeof window !== "undefined" && !!window.webkit?.messageHandlers?.bridge;

export function postEvent<K extends keyof NativeEventMap>(
  type: K,
  payload: NativeEventMap[K],
): void {
  if (!isNativeHosted()) return;
  try {
    window.webkit!.messageHandlers.bridge.postMessage({ event: type, ...payload });
  } catch {
    // A crashed/reloading WebContent process drops messages silently;
    // Swift re-syncs full state on recovery, so this is safe to ignore.
  }
}

// ---------------------------------------------------------------------------
// Message store — the adapter between the bridge and Streamdown rendering
// ---------------------------------------------------------------------------

type Listener = () => void;

/**
 * Minimal observable store. React 19 subscribes via
 * `useSyncExternalStore(store.subscribe, () => store.messages)`, which skips
 * re-render whenever `Object.is(prev, next)` holds — so EVERY mutation must
 * install a fresh array reference, and the touched row gets a fresh object
 * identity. Sibling rows keep theirs, so per-message memoization still means
 * a bump only re-renders the touched message.
 */
export class NativeChatStore {
  private _messages: ChatMessage[] = [];
  private _theme: NativeTheme = "light";
  private _fontSize = 15;
  private _ready = false;
  private listeners = new Set<Listener>();

  get messages(): readonly ChatMessage[] {
    return this._messages;
  }
  get theme(): NativeTheme {
    return this._theme;
  }
  get fontSize(): number {
    return this._fontSize;
  }
  get ready(): boolean {
    return this._ready;
  }

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private bump(): void {
    for (const l of this.listeners) l();
  }

  // -- Command application (called by NativeBridge.dispatch) ---------------

  setMessages(messages: ChatMessage[]): void {
    // Full load / session switch. Produce fresh immutable objects so omitted
    // optional fields do not linger and React.memo comparisons stay accurate.
    this._messages = messages
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((incoming) => ({ ...incoming }));
    this.bump();
  }

  /** Replace (or insert) one message wholesale — used for parts-based turns. */
  upsertMessage(incoming: ChatMessage): void {
    const idx = this._messages.findIndex((m) => m.id === incoming.id);
    const next = this._messages.slice();
    if (idx >= 0) {
      // New object identity so memoized rows re-render with fresh parts.
      next[idx] = { ...incoming };
    } else {
      next.push(incoming);
      next.sort((a, b) => a.order - b.order);
    }
    this._messages = next;
    this.bump();
  }

  appendChunk(messageId: string, delta: string, target: StreamTarget): void {
    const { msg, next } = this.findOrSpawnStreaming(messageId);
    if (target === "reasoning") {
      msg.reasoning = (msg.reasoning ?? "") + delta;
    } else {
      msg.content += delta;
    }
    msg.streamState = "streaming";
    // New array reference — required for useSyncExternalStore to see the
    // change (Object.is on the old array would swallow the update).
    this._messages = next;
    this.bump();
  }

  finishStream(messageId: string, usage: TokenUsage | null | undefined): void {
    const idx = this._messages.findIndex((m) => m.id === messageId);
    if (idx < 0) return;
    const prev = this._messages[idx]!;
    const msg: ChatMessage = { ...prev, streamState: "done" };
    if (usage) {
      // Surface usage in the footer; the component layer reads it.
      (msg as ChatMessage & { usage?: TokenUsage }).usage = usage;
    }
    const next = this._messages.slice();
    next[idx] = msg;
    this._messages = next;
    this.bump();
  }

  setTheme(theme: NativeTheme, fontSize: number): void {
    this._theme = theme;
    this._fontSize = fontSize;
    document.documentElement.dataset.theme = theme;
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.style.setProperty(
      "--native-font-size",
      `${fontSize}px`,
    );
    this.bump();
  }

  markReady(): void {
    this._ready = true;
    this.bump();
  }

  /** Locate a streaming row, cloning it (and the array) so the mutation is
   *  visible to `useSyncExternalStore`; other rows keep their identities. */
  private findOrSpawnStreaming(messageId: string): { msg: ChatMessage; next: ChatMessage[] } {
    const idx = this._messages.findIndex((m) => m.id === messageId);
    if (idx >= 0) {
      const next = this._messages.slice();
      next[idx] = { ...this._messages[idx]! };
      return { msg: next[idx]!, next };
    }
    const spawned: ChatMessage = {
      id: messageId,
      role: "assistant",
      order: this._messages.reduce((max, m) => Math.max(max, m.order), -1) + 1,
      content: "",
      streamState: "streaming",
    };
    return { msg: spawned, next: [...this._messages, spawned] };
  }
}

// ---------------------------------------------------------------------------
// Smart scrolling — sticky bottom that respects the reader
// ---------------------------------------------------------------------------

/**
 * Scroll policy for the in-WebView virtual list:
 * - While pinned to the bottom, content growth auto-scrolls (stream follow).
 * - The moment the user scrolls > threshold away from the bottom, auto-scroll
 *   pauses so they can read history undisturbed.
 * - Returning to the bottom (or the native layer sending a new user
 *   message, i.e. `setMessages` with a fresh user turn) re-arms pinning.
 * - `isAtBottom` is reported to Swift so the composer can show a
 *   "jump to latest" affordance natively.
 */
export class SmartScroller {
  private pinned = true;
  private rafId: number | null = null;
  private readonly threshold = 80; // px from bottom considered "at bottom"
  private readonly handleScroll: () => void;
  private readonly resizeObserver: ResizeObserver;
  private mutationObserver: MutationObserver | null = null;
  private observedChild: Element | null = null;

  constructor(private container: HTMLElement) {
    this.handleScroll = () => this.onScroll();
    container.addEventListener("scroll", this.handleScroll, { passive: true });
    // Content growth (streaming chunks) and view resizing both re-pin.
    this.resizeObserver = new ResizeObserver(() => this.scheduleStabilize());
    this.resizeObserver.observe(container);
    this.observeContentChild(this.resizeObserver);
  }

  /**
   * React mounts the streamed list as this container's first child only
   * AFTER `createRoot(container).render(...)` — at bridge-install time
   * `firstElementChild` is still null. The outer container has a fixed
   * viewport height, so without watching the actual content element a
   * growing stream never fires a resize and auto-scroll silently dies.
   * A MutationObserver bridges the mount race (and React root swaps).
   */
  private observeContentChild(observer: ResizeObserver): void {
    const sync = (): void => {
      const child = this.container.firstElementChild;
      if (child !== this.observedChild) {
        if (this.observedChild) {
          observer.unobserve(this.observedChild);
        }
        this.observedChild = child;
        if (child) {
          observer.observe(child);
        }
      }
    };
    sync();
    this.mutationObserver = new MutationObserver(sync);
    this.mutationObserver.observe(this.container, { childList: true });
  }

  /** Release DOM listeners, observers, and any pending animation frame. */
  dispose(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.container.removeEventListener("scroll", this.handleScroll);
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    this.resizeObserver.disconnect();
    this.observedChild = null;
  }

  /** The scroll container this scroller is bound to (React mounts inside it). */
  get element(): HTMLElement {
    return this.container;
  }

  /** Native layer just rendered a new user turn → snap down and re-arm. */
  notifyUserTurnSent(): void {
    this.pinned = true;
    this.scrollToBottom("smooth");
  }

  scrollToBottom(behavior: ScrollBehavior = "auto"): void {
    this.container.scrollTo({ top: this.container.scrollHeight, behavior });
  }

  private isNearBottom(): boolean {
    const { scrollTop, scrollHeight, clientHeight } = this.container;
    return scrollHeight - scrollTop - clientHeight <= this.threshold;
  }

  private onScroll(): void {
    const near = this.isNearBottom();
    if (near !== this.pinned) {
      this.pinned = near;
      postEvent("scrollBottomChanged", { isAtBottom: near });
    }
  }

  /** Follow content growth while pinned; fires on each resize burst. */
  private scheduleStabilize(): void {
    if (!this.pinned) return;
    if (this.rafId !== null) return;
    this.rafId = requestAnimationFrame(() => {
      this.rafId = null;
      if (this.pinned) this.scrollToBottom();
    });
  }

  /** Report height to native when using an outer native scroll container. */
  reportHeight(): void {
    postEvent("contentHeightChanged", {
      height: this.container.scrollHeight,
    });
  }
}

// ---------------------------------------------------------------------------
// Bridge installation
// ---------------------------------------------------------------------------

export interface NativeBridgeHandle {
  store: NativeChatStore;
  scroller: SmartScroller | null;
  /** UI helpers for code headers / links / file references. */
  ui: {
    copyCode(code: string, language?: string): void;
    openLink(url: string): void;
    fileAction(action: "preview" | "openInEditor", filePath: string, line?: number): void;
    regenerate(messageId: string): void;
    recallMessage(messageId: string): void;
    editMessage(messageId: string, content: string): void;
  };
}

/**
 * Mounts `window.NativeBridge` and wires the store. Call once from the
 * render bundle's bootstrap, then emit `ready` after the first paint.
 *
 * @param container the scroll container that hosts the Streamdown list.
 */
export function installNativeBridge(container?: HTMLElement | null): NativeBridgeHandle {
  const store = new NativeChatStore();
  const scroller = container ? new SmartScroller(container) : null;

  window.NativeBridge = {
    dispatch(commandJson: string): void {
      let command: NativeCommand;
      try {
        command = JSON.parse(commandJson) as NativeCommand;
      } catch (err) {
        postEvent("error", { message: `bad command json: ${String(err)}` });
        return;
      }
      if (command.v !== 1) {
        postEvent("error", { message: `unsupported protocol v${command.v}` });
        return;
      }
      const p = command.payload ?? {};
      switch (command.type) {
        case "setMessages":
          if (p.messages) {
            store.setMessages(p.messages);
            // A fresh user turn implies "send": re-arm stickiness.
            const last = p.messages[p.messages.length - 1];
            if (last?.role === "user") scroller?.notifyUserTurnSent();
          }
          break;
        case "appendChunk":
          if (p.messageId && typeof p.delta === "string") {
            store.appendChunk(p.messageId, p.delta, p.target ?? "content");
          }
          break;
        case "finishStream":
          if (p.messageId) store.finishStream(p.messageId, p.usage ?? null);
          break;
        case "upsertMessage":
          if (p.message) store.upsertMessage(p.message);
          break;
        case "setTheme":
          store.setTheme(p.theme ?? "light", p.fontSize ?? 15);
          break;
        default:
          postEvent("error", { message: `unknown command ${(command as NativeCommand).type}` });
      }
    },
  };

  return {
    store,
    scroller,
    ui: {
      copyCode(code, language) {
        // Native clipboard (NSPasteboard / UIPasteboard) + native toast.
        postEvent("copyCode", { code, language });
        // Fallback for the regular browser build.
        if (!isNativeHosted() && navigator.clipboard) {
          void navigator.clipboard.writeText(code);
        }
      },
      openLink(url) {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          return;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
        const safeUrl = parsed.toString();
        // In WebView the native layer routes http(s) to the default
        // browser via WKNavigationDelegate; this covers programmatic opens.
        postEvent("openLink", { url: safeUrl });
        if (!isNativeHosted()) window.open(safeUrl, "_blank", "noopener,noreferrer");
      },
      fileAction(action, filePath, line) {
        postEvent("fileAction", { action, filePath, line });
      },
      regenerate(messageId) {
        postEvent("regenerate", { messageId });
      },
      recallMessage(messageId) {
        postEvent("recallMessage", { messageId });
      },
      editMessage(messageId, content) {
        postEvent("editMessage", { messageId, content });
      },
    },
  };
}

// Small indirection so tests can observe the ready handshake.
let storeReadySignal: (() => void) | null = null;
export function __setReadySignalForTests(fn: (() => void) | null): void {
  storeReadySignal = fn;
}

/**
 * Emit `ready` — but only after React has actually painted the tree, so the
 * first `setMessages` lands on mounted components (no cold-start flicker).
 */
export function notifyNativeReady(): void {
  storeReadySignal?.();
  postEvent("ready", {});
}
