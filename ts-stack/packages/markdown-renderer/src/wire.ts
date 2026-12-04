/**
 * wire.ts
 *
 * Versioned bridge wire protocol shared by the WKWebView render bundle
 * (apps/webview) and the Web workbench. Mirrored 1:1 by the Swift
 * `Codable` structs in `AgentCoreKit/WebView/MarkdownWebBridge.swift`.
 * Change both sides together.
 */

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
