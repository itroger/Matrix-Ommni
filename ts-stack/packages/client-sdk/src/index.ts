// Shared pure transcript/tool logic and the framework-agnostic SSE reducer
// used by both the Web workbench and the CLI TUI.
export * from "./omni-transcript.ts";
export { taskStatus } from "./task-status.ts";
export * from "./omni-sse-reducer.ts";
export * from "./sse.ts";

// Official `@mastra/client-js` re-exports & factory
export {
  MastraClient,
  MastraClientError,
  MastraRequestContext,
  createMastraClientTool,
  createMatrixMastraClient,
} from "./mastra-client.ts";

// Matrix client & structured errors/types
export { MatrixClientError, type FetchLike } from "./http.ts";
export { getAssetUrl } from "./assets.ts";
export { OmniClient, type OmniClientOptions } from "./client.ts";
export type {
  AgentNetworkStreamResult,
  ConnectionState,
  MastraNetworkChunk,
  SubscribeEventsHandlers,
} from "./streaming.ts";
export type {
  ChatWorkspaceSkillSummary,
  LogStreamSummary,
  LogTailResponse,
  LogsCatalog,
  MCPToolSummary,
  OpenCodeMCPServer,
} from "./workspace.ts";
export type { OmniHealthStatus } from "@matrix-agent/shared-types";
