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
export {
  MATRIX_AGENT_ID,
  MATRIX_API,
  MATRIX_RESOURCE_ID,
  NATIVE_API,
  WORKING_MEMORY_THREAD_ID,
  MatrixClientError,
  type FetchLike,
} from "./http.ts";
export { getAssetUrl } from "./assets.ts";
export { OmniClient, type OmniClientOptions } from "./client.ts";
export {
  streamNetworkTask,
  type AgentNetworkStreamResult,
  type ConnectionState,
  type MastraNetworkChunk,
  type SubscribeEventsHandlers,
} from "./streaming.ts";
export {
  listWorkflowSummaries,
  resumeWorkflowRun,
  streamWorkflowRun,
} from "./workflows.ts";
export { synthesizeSpeech, transcribeAudio } from "./voice.ts";
export type {
  ChatWorkspaceSkillSummary,
  LogStreamSummary,
  LogTailResponse,
  LogsCatalog,
  MCPToolSummary,
  OpenCodeMCPServer,
} from "./workspace.ts";
export type { OmniHealthStatus } from "@matrix-agent/shared-types";
