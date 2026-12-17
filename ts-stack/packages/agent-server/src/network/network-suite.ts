import { Agent } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import { createTool } from "@mastra/core/tools";
import type { ResolvedModel } from "@matrix-agent/core-infra";
import { DEFAULT_MODEL_TIER, type ModelTier } from "@matrix-agent/shared-types";
import { z } from "zod";
import { createTypedRequestContext } from "../mastra/context/turn-context.ts";
import { DEFAULT_WORKING_MEMORY_THREAD_ID } from "../memory/memory-types.ts";
import type { AgentNetworkDeps } from "./network-types.ts";

export interface NetworkRequestContextValues {
  resolved: ResolvedModel;
  tier: ModelTier;
}

export interface MatrixNetworkAgentSuite {
  researchAgent: Agent<any, any, any, NetworkRequestContextValues>;
  workspaceAgent: Agent<any, any, any, NetworkRequestContextValues>;
  writerAgent: Agent<any, any, any, NetworkRequestContextValues>;
  supervisor: Agent<any, any, any, NetworkRequestContextValues>;
}

export function createNetworkRequestContext(
  resolved: ResolvedModel,
  tier: ModelTier,
): RequestContext<NetworkRequestContextValues> {
  return createTypedRequestContext<NetworkRequestContextValues>({
    resolved,
    tier,
  });
}

export function resolveNetworkModelFromContext(
  deps: AgentNetworkDeps,
  requestContext?: RequestContext<NetworkRequestContextValues>,
) {
  const resolved = requestContext?.get("resolved");
  if (resolved?.model) return resolved.model;
  // Native `/agents/networkSupervisor/network` requests arrive from
  // `@mastra/client-js` with a JSON `requestContext` (for example
  // `{ modelTier }`), so resolve the tier through the Matrix ModelRouter.
  const requestedTier = requestContext?.get("modelTier" as never) as unknown;
  const tier: ModelTier = requestedTier === "cloud-fast" ? "cloud-fast" : DEFAULT_MODEL_TIER;
  return deps.modelRouter.resolve(tier, "chat").model;
}

function buildRagTools(deps: AgentNetworkDeps): Record<string, any> {
  const ragTools: Record<string, any> = {};
  try {
    if (typeof deps.ragEngine.createVectorQueryTool === "function") {
      ragTools.rag_vector_query = deps.ragEngine.createVectorQueryTool({
        id: "rag_vector_query",
        enableFilter: true,
        includeSources: true,
        rerank: true,
      });
    }
    if (typeof deps.ragEngine.createGraphRAGTool === "function") {
      ragTools.rag_graph_query = deps.ragEngine.createGraphRAGTool({
        id: "rag_graph_query",
        includeSources: true,
      });
    }
  } catch {
    // Optional when ragEngine is initialized without an embedder in unit tests
  }
  return ragTools;
}

function buildWorkspaceTools(deps: AgentNetworkDeps): Record<string, any> {
  // Reuse native Mastra `Tool` instances directly from `MatrixMCPHub` instead of
  // hand-wrapping `mcpHub.invokeTool(...)` per tool.
  const workspaceTools: Record<string, any> = {};
  const mcpToolBindings: Array<[string, string]> = [
    ["get_git_status", "git.status"],
    ["get_calendar_today", "apple.calendar.today"],
    ["list_recent_notes", "apple.notes.list"],
  ];
  for (const [alias, canonical] of mcpToolBindings) {
    const nativeTool =
      typeof deps.mcpHub.getMastraTool === "function"
        ? deps.mcpHub.getMastraTool(canonical)
        : undefined;
    if (nativeTool) {
      workspaceTools[alias] = nativeTool;
    }
  }
  return workspaceTools;
}

/** Builds the supervisor + specialist agent suite on the unified Mastra runtime. */
export function createMatrixNetworkSuite(deps: AgentNetworkDeps): MatrixNetworkAgentSuite {
  const model = ({
    requestContext,
  }: {
    requestContext?: RequestContext<NetworkRequestContextValues>;
  }) => resolveNetworkModelFromContext(deps, requestContext);

  const memoryEngine = deps.memoryEngine;
  const nativeMemory = memoryEngine?.memory;

  const researchAgent = new Agent<any, any, any, NetworkRequestContextValues>({
    id: "research-agent",
    name: "Research Agent",
    description:
      "Gathers facts, architecture details, and user preferences from the local RAG knowledge base and long-term pgvector memory. Use for knowledge base / architecture docs / user memory lookups.",
    instructions:
      "You are a specialist research agent. Use your `@mastra/rag` knowledge base tools (`rag_vector_query`, `rag_graph_query`) and long-term memory recall tool (`memory_recall`) to gather accurate facts, architecture details, and user preferences relevant to the request. Return concise, factual bullet points with sources.",
    model,
    tools: {
      ...buildRagTools(deps),
      memory_recall: createTool({
        id: "memory_recall",
        description:
          "Recall relevant user profile (Working Memory) and pgvector long-term memories.",
        inputSchema: z.object({
          query: z.string().min(1),
          limit: z.number().int().min(1).max(10).default(5),
        }),
        execute: async (context) => {
          const [workingMemory, hits] = await Promise.all([
            memoryEngine && nativeMemory
              ? nativeMemory
                  .getWorkingMemory({
                    threadId: DEFAULT_WORKING_MEMORY_THREAD_ID,
                    resourceId: memoryEngine.resourceId,
                  })
                  .then((value) => value ?? "")
                  .catch(() => "")
              : Promise.resolve(""),
            memoryEngine
              ? memoryEngine.recallSemantic(context.query, { topK: context.limit }).catch(() => [])
              : Promise.resolve([]),
          ]);
          return {
            workingMemory: workingMemory || "(empty)",
            memories: hits.map((m) => ({
              kind: m.kind,
              content: m.content,
              similarity: m.similarity,
            })),
          };
        },
      }),
    },
  });

  const workspaceAgent = new Agent<any, any, any, NetworkRequestContextValues>({
    id: "workspace-agent",
    name: "Workspace Agent",
    description:
      "Inspects live macOS workspace state: Git status, today's Apple Calendar events, and recent Apple Notes. Use for live Git status, Calendar events, or Apple Notes.",
    instructions:
      "You are a specialist macOS workspace & schedule agent. Use your tools to inspect current Git status, today's Apple Calendar events, and recent Apple Notes. Return factual structured status.",
    model,
    tools: buildWorkspaceTools(deps),
  });

  const writerAgent = new Agent<any, any, any, NetworkRequestContextValues>({
    id: "writer-agent",
    name: "Writer Agent",
    description:
      "Synthesizes gathered facts into a clear, well-structured Chinese Markdown deliverable. Use to polish or structure complex deliverables.",
    instructions:
      "You are a specialist technical writer and synthesizer. Given facts gathered by other agents, synthesize a clear, well-structured Chinese Markdown deliverable with actionable priorities and concise formatting.",
    model,
  });

  const supervisorScorers =
    typeof deps.evalsEngine?.buildAgentScorers === "function"
      ? deps.evalsEngine.buildAgentScorers(0.25)
      : undefined;

  const supervisor = new Agent<any, any, any, NetworkRequestContextValues>({
    id: "matrix-network-supervisor",
    name: "Matrix Network Supervisor",
    instructions: [
      "You are the routing coordinator of Matrix Agent Network.",
      "Analyze the user's goal and delegate subtasks to the most suitable specialist agents using the `agent-researchAgent`, `agent-workspaceAgent`, and `agent-writerAgent` delegation tools:",
      "- Use `Research Agent` for knowledge base / architecture docs / user memory lookups.",
      "- Use `Workspace Agent` for live Git status, Calendar events, or Apple Notes.",
      "- Use `Writer Agent` to polish or structure complex deliverables when needed.",
      "After gathering the necessary specialist outputs, provide a clear, concise final answer in Chinese.",
    ].join("\n"),
    model,
    ...(nativeMemory ? { memory: nativeMemory } : {}),
    ...(supervisorScorers ? { scorers: supervisorScorers } : {}),
    agents: { researchAgent, workspaceAgent, writerAgent },
  });

  return { researchAgent, workspaceAgent, writerAgent, supervisor };
}
