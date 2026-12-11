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
  extractImageResult,
  formatDuration,
  formatToolResult,
  toolArgPreview,
} from "./components.tsx";
export type { ImageToolResult, ToolLike } from "./components.tsx";

export { formatLiveDuration, LiveDuration, useNow } from "./live-duration.tsx";

export {
  extractTodos,
  friendlyToolLabel,
  isQuestionTool,
  isTodoTool,
  QuestionCard,
  TodoCard,
} from "./structured-parts.tsx";
export { PartsTimeline } from "./parts-timeline.tsx";
export { AssistantTurnRow, UserAttachmentList, UserTurnRow } from "./turn-rows.tsx";
export type { AssistantTurnRowProps, UserTurnRowProps } from "./turn-rows.tsx";
export { ImageGenerationCard, isImageTool } from "./image-card.tsx";
export { answerAtoms, resultText } from "./question-answers.ts";

export {
  ChatIcon,
  XIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronIcon,
  CopyIcon,
  MatrixLogoIcon,
  PencilIcon,
  RefreshIcon,
  UndoIcon,
  TerminalIcon,
  DownloadIcon,
  ExpandIcon,
  ImageIcon,
} from "./icons.tsx";
