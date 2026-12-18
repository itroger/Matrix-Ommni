/**
 * wire.ts
 *
 * Versioned bridge wire protocol shared by the WKWebView render bundle
 * (apps/webview) and the Web workbench. Mirrored 1:1 by the Swift
 * `Codable` structs in `AgentCoreKit/WebView/MarkdownWebBridge.swift`.
 * Change both sides together.
 */

import type { TranscriptPart } from "@matrix-agent/shared-types";

export type NativeTheme = "light" | "dark";

export interface WireTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  /** Stable ordering key across incremental pushes. */
  order: number;
  content: string;
  streamState: "idle" | "streaming" | "done";
  /**
   * Authoritative ordered parts of an assistant turn (reasoning / tools /
   * text). The row renders the shared `PartsTimeline` (todo + question cards,
   * activity folding) exactly like the Web host.
   */
  parts?: TranscriptPart[];
  /** Turn duration label, e.g. "3.2s" (empty while streaming). */
  elapsedSec?: string;
  /** Interaction mode of the turn, mirrored from the Web workbench metadata. */
  mode?: "chat" | "code";
  /** Full model id of the turn (rendered as a friendly label, e.g. "DeepSeek V4.1 Flash"). */
  modelId?: string;
  /** Turn creation time (ISO), shown as a quiet clock label. */
  createdAt?: string;
  /** Turn completion time (ISO); the clock label prefers this when present. */
  completedAt?: string;
  /** Owning transcript entry id — the target for intents like regenerate. */
  turnId?: string;
  /** Token usage reported when the turn completed (cloud models). */
  usage?: WireTokenUsage;
  /** Turn-level error text shown as a failure banner. */
  error?: string;
  /** True when sending this optimistic user message failed. */
  failed?: boolean;
  /** Turn ended without a text answer because it was interrupted. */
  interrupted?: boolean;
  /** A live answerable question is shown natively; hide the running card. */
  hideRunningQuestion?: boolean;
}

/** Swift → JS command envelope. */
export interface NativeCommand {
  v: 1;
  type: "setMessages" | "setTheme" | "upsertMessage";
  payload: {
    messages?: ChatMessage[];
    message?: ChatMessage;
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
  regenerate: { messageId: string };
  /** User-prompt action bar: edit-and-resend (content already edited inline). */
  editMessage: { messageId: string; content: string };
  /** User-prompt action bar: recall (truncate + refill native composer). */
  recallMessage: { messageId: string };
  /** User-prompt action bar: retry the same failed message. */
  retryMessage: { messageId: string };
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
