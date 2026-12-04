/**
 * native-bridge.ts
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

// ---------------------------------------------------------------------------
// Wire types — MUST stay aligned with Swift `ChatMessageWire` / `TokenUsageWire`
// ---------------------------------------------------------------------------

export type NativeTheme = "light" | "dark";
export type StreamTarget = "content" | "reasoning";

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "reasoning" | "tool";
  /** Stable ordering key across incremental pushes. */
  order: number;
  content: string;
  reasoning?: string;
  toolName?: string;
  toolStatus?: "running" | "succeeded" | "failed";
  streamState: "idle" | "streaming" | "done";
}

/** Swift → JS command envelope. */
export interface NativeCommand {
  v: 1;
  type: "setMessages" | "appendChunk" | "finishStream" | "setTheme";
  payload: {
    messages?: ChatMessage[];
    messageId?: string;
    delta?: string;
    target?: StreamTarget;
    usage?: TokenUsage | null;
    theme?: NativeTheme;
    fontSize?: number;
  };
}

/** JS → Swift event payloads (mirrors Swift `NativeEvent`). */
export type NativeEventMap = {
  ready: Record<string, never>;
  copyCode: { code: string; language?: string };
  openLink: { url: string };
  fileAction: {
    action: "preview" | "openInEditor";
    filePath: string;
    line?: number;
  };
  contentHeightChanged: { height: number };
  scrollBottomChanged: { isAtBottom: boolean };
  error: { message: string };
};

declare global {
  interface Window {
    NativeBridge?: {
      /** Single entry point for Swift → JS commands. */
      dispatch(commandJson: string): void;
    };
    webkit?: {
      messageHandlers: {
        bridge: { postMessage(event: unknown): void };
      };
    };
  }
}

// ---------------------------------------------------------------------------
// Event plumbing (JS → Swift)
// ---------------------------------------------------------------------------

const isNativeHosted = (): boolean =>
  typeof window !== "undefined" && !!window.webkit?.messageHandlers?.bridge;

function postEvent<K extends keyof NativeEventMap>(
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
 * Minimal observable store. `ChatMessage.content` / `.reasoning` are mutated
 * in place during streaming, and `bump()` triggers re-render; Streamdown
 * memoizes per-message, so a bump only re-renders the touched message.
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
    // Full load / session switch. Replace by identity where possible so
    // Streamdown's per-message memo survives a session refresh.
    const byId = new Map(this._messages.map((m) => [m.id, m]));
    this._messages = messages
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((incoming) => {
        const existing = byId.get(incoming.id);
        if (!existing) return incoming;
        // Mutate the existing object so React keeps its subtree.
        Object.assign(existing, incoming);
        return existing;
      });
    this.bump();
  }

  appendChunk(messageId: string, delta: string, target: StreamTarget): void {
    const msg = this.findOrSpawnStreaming(messageId);
    if (target === "reasoning") {
      msg.reasoning = (msg.reasoning ?? "") + delta;
    } else {
      msg.content += delta;
    }
    msg.streamState = "streaming";
    this.bump();
  }

  finishStream(messageId: string, usage: TokenUsage | null | undefined): void {
    const msg = this._messages.find((m) => m.id === messageId);
    if (msg) {
      msg.streamState = "done";
      if (usage) {
        // Surface usage in the footer; the component layer reads it.
        (msg as ChatMessage & { usage?: TokenUsage }).usage = usage;
      }
      this.bump();
    }
  }

  setTheme(theme: NativeTheme, fontSize: number): void {
    this._theme = theme;
    this._fontSize = fontSize;
    document.documentElement.dataset.theme = theme;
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

  private findOrSpawnStreaming(messageId: string): ChatMessage {
    const existing = this._messages.find((m) => m.id === messageId);
    if (existing) return existing;
    const spawned: ChatMessage = {
      id: messageId,
      role: "assistant",
      order: this._messages.reduce((max, m) => Math.max(max, m.order), -1) + 1,
      content: "",
      streamState: "streaming",
    };
    this._messages.push(spawned);
    return spawned;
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

  constructor(private container: HTMLElement) {
    container.addEventListener("scroll", () => this.onScroll(), { passive: true });
    // Content growth (streaming chunks) and view resizing both re-pin.
    const observer = new ResizeObserver(() => this.scheduleStabilize());
    observer.observe(container);
    if (container.firstElementChild) observer.observe(container.firstElementChild);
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
  };
}

/**
 * Mounts `window.NativeBridge` and wires the store. Call once from the
 * conversation page's effect, then emit `ready` after the first paint.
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
        // In WebView the native layer routes http(s) to the default
        // browser via WKNavigationDelegate; this covers programmatic opens.
        postEvent("openLink", { url });
        if (!isNativeHosted()) window.open(url, "_blank", "noopener");
      },
      fileAction(action, filePath, line) {
        postEvent("fileAction", { action, filePath, line });
      },
    },
  };
}

/**
 * Emit `ready` — but only after React has actually painted the tree, so the
 * first `setMessages` lands on mounted components (no cold-start flicker).
 */
export function notifyNativeReady(): void {
  storeReadySignal?.();
  postEvent("ready", {});
}

// Small indirection so tests can observe the ready handshake.
let storeReadySignal: (() => void) | null = null;
export function __setReadySignalForTests(fn: (() => void) | null): void {
  storeReadySignal = fn;
}
