// Shared pure transcript/tool logic and the framework-agnostic SSE reducer
// used by both the Web workbench and the CLI TUI.

export type { OmniHealthStatus } from "@matrix-agent/shared-types";
export { getAssetUrl } from "./assets.ts";
export { OmniClient, type OmniClientOptions } from "./client.ts";
// Matrix client & structured errors/types
export {
  type FetchLike,
  MATRIX_AGENT_ID,
  MATRIX_API,
  MATRIX_RESOURCE_ID,
  MatrixClientError,
  NATIVE_API,
  WORKING_MEMORY_THREAD_ID,
} from "./http.ts";

// Official `@mastra/client-js` re-exports & factory
export {
  createMastraClientTool,
  createMatrixMastraClient,
  MastraClient,
  MastraClientError,
  MastraRequestContext,
} from "./mastra-client.ts";
export * from "./omni-sse-reducer.ts";
export * from "./omni-transcript.ts";
export * from "./sse.ts";
export {
  type AgentNetworkStreamResult,
  type ConnectionState,
  type MastraNetworkChunk,
  type SubscribeEventsHandlers,
  streamNetworkTask,
} from "./streaming.ts";
export { taskStatus } from "./task-status.ts";
export { synthesizeSpeech, transcribeAudio } from "./voice.ts";
export {
  cancelWorkflowRun,
  listWorkflowSummaries,
  resumeWorkflowRun,
  streamWorkflowRun,
} from "./workflows.ts";
export type {
  ChatWorkspaceSkillSummary,
  LogStreamSummary,
  LogsCatalog,
  LogTailResponse,
  MCPToolSummary,
  OpenCodeMCPServer,
} from "./workspace.ts";
