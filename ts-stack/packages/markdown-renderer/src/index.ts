/**
 * @matrix-agent/markdown-renderer
 *
 * Shared chat-transcript rendering core for the Matrix-Agent monorepo:
 * - Consumed by the Vite Web workbench (`apps/web`).
 * - Consumed by the WKWebView render bundle (`apps/webview`, Vite SPA).
 * - Owns the versioned Swift ⇄ JS bridge protocol (`wire.ts` / `bridge.ts`).
 */

export type { CollectedChatAttachments } from "./attachments.ts";
export {
  collectChatAttachments,
  formatAttachmentSize,
  isImageAttachment,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_ATTACHMENTS_TOTAL_BYTES,
  readChatAttachment,
} from "./attachments.ts";
export type { NativeBridgeHandle } from "./bridge.ts";

export {
  __setReadySignalForTests,
  installNativeBridge,
  isNativeHosted,
  NativeChatStore,
  notifyNativeReady,
  postEvent,
  SmartScroller,
} from "./bridge.ts";
export type { ImageToolResult, ToolLike } from "./components.tsx";
export {
  ActivityGroup,
  CollapsibleUserText,
  CopyButton,
  cn,
  displayToolName,
  extractImageResult,
  formatDuration,
  formatToolResult,
  IconActionButton,
  ReasoningBlock,
  ThinkingDots,
  ToolCallRow,
  toolArgPreview,
} from "./components.tsx";
export {
  ChatIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronIcon,
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  FileIcon,
  ImageIcon,
  MatrixLogoIcon,
  PencilIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  TerminalIcon,
  UndoIcon,
  XIcon,
} from "./icons.tsx";
export { ImageGenerationCard, isImageTool } from "./image-card.tsx";

export { formatLiveDuration, LiveDuration, useNow } from "./live-duration.tsx";
export { PartsTimeline } from "./parts-timeline.tsx";
export { answerAtoms, resultText } from "./question-answers.ts";
export {
  InlineMarkdown,
  MarkdownBlock,
  ReasoningMarkdown,
  reasoningTail,
  STREAMDOWN_COMPONENTS,
  STREAMDOWN_CONTROLS,
  STREAMDOWN_MERMAID,
  STREAMDOWN_PLUGINS,
  STREAMDOWN_SHIKI_THEME,
  StreamdownErrorBoundary,
} from "./streamdown.tsx";
export {
  extractTodos,
  friendlyToolLabel,
  isQuestionTool,
  isTodoTool,
  QuestionCard,
  TodoCard,
} from "./structured-parts.tsx";
export type { AssistantTurnRowProps, UserTurnRowProps } from "./turn-rows.tsx";
export {
  AssistantTurnRow,
  UserAttachmentEditor,
  UserAttachmentList,
  UserTurnRow,
} from "./turn-rows.tsx";
export type {
  ChatMessage,
  NativeCommand,
  NativeEventMap,
  NativeTheme,
  WireTokenUsage as TokenUsage,
} from "./wire.ts";
