/**
 * @matrix-agent/markdown-renderer
 *
 * Shared chat-transcript rendering core for the Matrix-AI monorepo:
 * - Consumed by the Next.js Web workbench (`apps/web`).
 * - Consumed by the WKWebView render bundle (`apps/webview`, Vite SPA).
 * - Owns the versioned Swift ⇄ JS bridge protocol (`wire.ts` / `bridge.ts`).
 */

export type {
  ChatMessage,
  NativeCommand,
  NativeEventMap,
  NativeTheme,
  StreamTarget,
  TokenUsage,
} from "./wire.ts";

export {
  NativeChatStore,
  SmartScroller,
  installNativeBridge,
  isNativeHosted,
  notifyNativeReady,
  postEvent,
  __setReadySignalForTests,
} from "./bridge.ts";
export type { NativeBridgeHandle } from "./bridge.ts";

export {
  MarkdownBlock,
  ReasoningMarkdown,
  STREAMDOWN_COMPONENTS,
  STREAMDOWN_CONTROLS,
  STREAMDOWN_MERMAID,
  STREAMDOWN_PLUGINS,
  STREAMDOWN_SHIKI_THEME,
  StreamdownErrorBoundary,
  reasoningTail,
} from "./streamdown.tsx";

export {
  ActivityGroup,
  CollapsibleUserText,
  CopyButton,
  IconActionButton,
  ReasoningBlock,
  ThinkingDots,
  ToolCallRow,
  cn,
  displayToolName,
  formatDuration,
  formatToolResult,
  toolArgPreview,
} from "./components.tsx";
export type { ToolLike } from "./components.tsx";

export {
  CheckIcon,
  ChevronDownIcon,
  ChevronIcon,
  CopyIcon,
  MatrixLogoIcon,
  SparkIcon,
  TerminalIcon,
} from "./icons.tsx";
