import type { ApiRoute } from "@mastra/core/server";
import {
  chatRoute,
  handleChatStream,
  handleNetworkStream,
  handleWorkflowStream,
  networkRoute,
  toAISdkFormat,
  toAISdkStream,
  toAISdkV5Stream,
  workflowRoute,
} from "@mastra/ai-sdk";

export {
  chatRoute,
  handleChatStream,
  handleNetworkStream,
  handleWorkflowStream,
  networkRoute,
  toAISdkFormat,
  toAISdkStream,
  toAISdkV5Stream,
  workflowRoute,
};

/**
 * Creates official `@mastra/ai-sdk` Vercel AI SDK UI-message stream routes
 * (`useChat`-compatible) mounted onto `new Mastra({ server: { apiRoutes } })`:
 * - `POST {MASTRA_API_PREFIX}/ai-sdk/chat` -> `matrixChat` agent
 * - `POST {MASTRA_API_PREFIX}/ai-sdk/network` -> `networkSupervisor` agent network
 * - `POST {MASTRA_API_PREFIX}/ai-sdk/workflow/:workflowId` -> registered workflows
 */
export function createMatrixAISdkApiRoutes(): ApiRoute[] {
  return [
    chatRoute({
      path: "/ai-sdk/chat",
      agent: "matrixChat",
      sendReasoning: true,
      sendSources: true,
    }) as unknown as ApiRoute,
    networkRoute({
      path: "/ai-sdk/network",
      agent: "networkSupervisor",
    }) as unknown as ApiRoute,
    workflowRoute({
      path: "/ai-sdk/workflow/:workflowId",
    }) as unknown as ApiRoute,
  ];
}
