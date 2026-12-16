import { Agent } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import { createTypedRequestContext } from "../mastra/context/turn-context.ts";
import { createTool } from "@mastra/core/tools";
import { trace } from "@opentelemetry/api";
import { z } from "zod";
import type {
  ModelRouter,
  MatrixPostgresStore,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { EvalRunRecord, MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";

export interface AgentNetworkDeps {
  modelRouter: ModelRouter;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  ragEngine: MatrixRagEngine;
  evalsEngine: MatrixEvalsEngine;
}

export interface SpecialistAgentInfo {
  id: string;
  name: string;
  role: string;
  capabilities: string[];
}

export interface AgentNetworkRunResult {
  networkName: string;
  traceId: string;
  modelId: string;
  durationMs: number;
  finalAnswer: string;
  delegatedAgents: string[];
  interactionHistory: Record<
    string,
    Array<{ input: string; output: string; timestamp: string }>
  >;
  interactionSummary: string;
  evaluation: EvalRunRecord;
}

const NETWORK_NAME = "matrix-collaborative-network";

function serializePayload(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return String(value ?? "");
  }
}

function summarizeInteractionHistory(
  interactionHistory: AgentNetworkRunResult["interactionHistory"],
): { delegatedAgents: string[]; interactionSummary: string } {
  const interactionSummary =
    Object.entries(interactionHistory)
      .map(([agent, entries]) => `${agent}: ${entries.map((e) => e.output).join(" | ")}`)
      .join("\n") || "(no specialist delegation occurred)";
  const delegatedAgents = Object.keys(interactionHistory).filter(
    (k) => (interactionHistory[k]?.length ?? 0) > 0,
  );
  return { delegatedAgents, interactionSummary };
}

/**
 * Multi-Agent Collaboration Engine powered by native Mastra supervisor agents
 * (the successor of the deprecated `AgentNetwork` primitive).
 * Routes complex user goals across specialist agents (`research-agent`,
 * `workspace-agent`, `writer-agent`) through a supervisor that delegates via
 * subagent tools, records OTel trace spans, and evaluates final output via
 * Mastra scorers.
 */
interface NetworkRequestContextValues {
  resolved: ResolvedModel;
  tier: ModelTier;
}

function resolveNetworkTraceId(): string {
  const activeSpan = trace.getActiveSpan();
  const otelTraceId = activeSpan?.spanContext()?.traceId;
  if (otelTraceId && !/^0+$/.test(otelTraceId)) {
    return otelTraceId;
  }
  return crypto.randomUUID().replace(/-/g, "");
}

export class MatrixAgentNetworkEngine {
  private readonly deps: AgentNetworkDeps;
  private suite?: {
    researchAgent: Agent<any, any, any, NetworkRequestContextValues>;
    workspaceAgent: Agent<any, any, any, NetworkRequestContextValues>;
    writerAgent: Agent<any, any, any, NetworkRequestContextValues>;
    supervisor: Agent<any, any, any, NetworkRequestContextValues>;
  };

  constructor(deps: AgentNetworkDeps) {
    this.deps = deps;
  }

  private createNetworkRequestContext(
    resolved: ResolvedModel,
    tier: ModelTier,
  ): RequestContext<NetworkRequestContextValues> {
    return createTypedRequestContext<NetworkRequestContextValues>({
      resolved,
      tier,
    });
  }

  listSpecialists(): SpecialistAgentInfo[] {
    return [
      {
        id: "research-agent",
        name: "Research Agent",
        role: "知识库与长期记忆检索专家",
        capabilities: [
          "检索 @mastra/rag 本地文档知识库",
          "检索 pgvector 跨会话长期记忆与用户画像",
        ],
      },
      {
        id: "workspace-agent",
        name: "Workspace Agent",
        role: "本机工作区与日程采集专家",
        capabilities: [
          "读取工作区 Git 状态",
          "查询今日 Apple Calendar 日程与最近 Apple Notes",
        ],
      },
      {
        id: "writer-agent",
        name: "Writer Agent",
        role: "结构化综合与方案撰写专家",
        capabilities: [
          "整合多方信息为清晰的 Markdown 行动计划或技术报告",
          "提炼结论、优先级与风险点",
        ],
      },
    ];
  }

  private getOrCreateAgentSuite(): NonNullable<MatrixAgentNetworkEngine["suite"]> {
    if (this.suite) return this.suite;

    const resolveModelFromContext = ({
      requestContext,
    }: {
      requestContext?: RequestContext<NetworkRequestContextValues>;
    }) => {
      const resolved = requestContext?.get("resolved");
      if (resolved?.model) return resolved.model;
      // Native `/agents/networkSupervisor/network` requests arrive from
      // `@mastra/client-js` with a JSON `requestContext` (for example
      // `{ modelTier }`), so resolve the tier through the Matrix ModelRouter.
      const requestedTier = requestContext?.get("modelTier" as never) as unknown;
      const tier: ModelTier = requestedTier === "cloud-fast" ? "cloud-fast" : "local";
      return this.deps.modelRouter.resolve(tier, "chat").model;
    };

    const ragTools: Record<string, any> = {};
    try {
      if (typeof this.deps.ragEngine.createVectorQueryTool === "function") {
        ragTools.rag_vector_query = this.deps.ragEngine.createVectorQueryTool({
          id: "rag_vector_query",
          enableFilter: true,
          includeSources: true,
          rerank: true,
        });
      }
      if (typeof this.deps.ragEngine.createGraphRAGTool === "function") {
        ragTools.rag_graph_query = this.deps.ragEngine.createGraphRAGTool({
          id: "rag_graph_query",
          includeSources: true,
        });
      }
    } catch {
      // Optional when ragEngine is initialized without an embedder in unit tests
    }

    const researchAgent = new Agent<any, any, any, NetworkRequestContextValues>({
      id: "research-agent",
      name: "Research Agent",
      description:
        "Gathers facts, architecture details, and user preferences from the local RAG knowledge base and long-term pgvector memory. Use for knowledge base / architecture docs / user memory lookups.",
      instructions:
        "You are a specialist research agent. Use your `@mastra/rag` knowledge base tools (`rag_vector_query`, `rag_graph_query`) and long-term memory recall tool (`memory_recall`) to gather accurate facts, architecture details, and user preferences relevant to the request. Return concise, factual bullet points with sources.",
      model: resolveModelFromContext,
      tools: {
        ...ragTools,
        memory_recall: createTool({
          id: "memory_recall",
          description: "Recall relevant user profile (Working Memory) and pgvector long-term memories.",
          inputSchema: z.object({
            query: z.string().min(1),
            limit: z.number().int().min(1).max(10).default(5),
          }),
          execute: async (context) => {
            const [workingMemory, hits] = await Promise.all([
              this.deps.memoryEngine
                ? this.deps.memoryEngine.getWorkingMemory().catch(() => "")
                : Promise.resolve(""),
              this.deps.memoryEngine
                ? this.deps.memoryEngine
                    .recallSemantic(context.query, { topK: context.limit })
                    .catch(() => [])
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
        typeof this.deps.mcpHub.getMastraTool === "function"
          ? this.deps.mcpHub.getMastraTool(canonical)
          : undefined;
      if (nativeTool) {
        workspaceTools[alias] = nativeTool;
      }
    }

    const workspaceAgent = new Agent<any, any, any, NetworkRequestContextValues>({
      id: "workspace-agent",
      name: "Workspace Agent",
      description:
        "Inspects live macOS workspace state: Git status, today's Apple Calendar events, and recent Apple Notes. Use for live Git status, Calendar events, or Apple Notes.",
      instructions:
        "You are a specialist macOS workspace & schedule agent. Use your tools to inspect current Git status, today's Apple Calendar events, and recent Apple Notes. Return factual structured status.",
      model: resolveModelFromContext,
      tools: workspaceTools,
    });

    const writerAgent = new Agent<any, any, any, NetworkRequestContextValues>({
      id: "writer-agent",
      name: "Writer Agent",
      description:
        "Synthesizes gathered facts into a clear, well-structured Chinese Markdown deliverable. Use to polish or structure complex deliverables.",
      instructions:
        "You are a specialist technical writer and synthesizer. Given facts gathered by other agents, synthesize a clear, well-structured Chinese Markdown deliverable with actionable priorities and concise formatting.",
      model: resolveModelFromContext,
    });

    const supervisorScorers =
      typeof this.deps.evalsEngine?.buildAgentScorers === "function"
        ? this.deps.evalsEngine.buildAgentScorers(0.25)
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
      model: resolveModelFromContext,
      ...(typeof this.deps.memoryEngine?.getMemory === "function"
        ? { memory: this.deps.memoryEngine.getMemory() }
        : {}),
      ...(supervisorScorers ? { scorers: supervisorScorers } : {}),
      agents: { researchAgent, workspaceAgent, writerAgent },
    });

    this.suite = {
      researchAgent,
      workspaceAgent,
      writerAgent,
      supervisor,
    };
    return this.suite;
  }

  /**
   * Returns the singleton specialist & supervisor agents for registration on the
   * unified `Mastra` instance so Studio, A2A, and runtime executions share the
   * exact same agent instances.
   */
  getStudioAgents(_tier: ModelTier = "local"): Record<string, Agent> {
    const { researchAgent, workspaceAgent, writerAgent, supervisor } =
      this.getOrCreateAgentSuite();
    return {
      researchAgent: researchAgent as unknown as Agent,
      workspaceAgent: workspaceAgent as unknown as Agent,
      writerAgent: writerAgent as unknown as Agent,
      networkSupervisor: supervisor as unknown as Agent,
    };
  }

  /**
   * Invokes Mastra v1's native `Agent.network()` routing loop directly on the
   * singleton supervisor agent.
   */
  async runNativeNetwork(params: {
    task: string;
    modelTier?: ModelTier;
    maxSteps?: number;
    threadId?: string;
    resourceId?: string;
  }) {
    const tier: ModelTier = params.modelTier ?? "cloud-fast";
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const requestContext = this.createNetworkRequestContext(resolved, tier);
    const { supervisor } = this.getOrCreateAgentSuite();
    const traceId = resolveNetworkTraceId();

    return this.deps.modelRouter.executeWithGuard(
      resolved,
      `mastra:network:native:${traceId.slice(0, 8)}`,
      async () =>
        supervisor.network(params.task, {
          maxSteps: params.maxSteps ?? 12,
          requestContext,
          ...(params.threadId
            ? {
                memory: {
                  thread: params.threadId,
                  resource: params.resourceId ?? "matrix-user",
                },
              }
            : {}),
        }),
      { priority: "normal" },
    );
  }

  async runTask(params: {
    task: string;
    modelTier?: ModelTier;
  }): Promise<AgentNetworkRunResult> {
    const tier: ModelTier = params.modelTier ?? "cloud-fast";
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const requestContext = this.createNetworkRequestContext(resolved, tier);
    const { supervisor } = this.getOrCreateAgentSuite();
    const startedAt = Date.now();
    const traceId = resolveNetworkTraceId();
    const callArgs = new Map<string, unknown>();
    const callAgents = new Map<string, string>();
    const interactionHistory: AgentNetworkRunResult["interactionHistory"] = {};
    let fullText = "";

    await this.deps.modelRouter.executeWithGuard(
      resolved,
      `mastra:network:run:${traceId.slice(0, 8)}`,
      async () => {
        const streamResult = await supervisor.stream(params.task, {
          maxSteps: 12,
          requestContext,
        });

        let streamError: unknown = null;
        for await (const part of streamResult.fullStream) {
          if (part.type === "tool-call") {
            const { toolName, toolCallId, args } = part.payload;
            if (toolName?.startsWith("agent-")) {
              callArgs.set(toolCallId, args);
              callAgents.set(toolCallId, toolName.slice("agent-".length));
            }
          } else if (part.type === "tool-result") {
            const { toolName, toolCallId, result } = part.payload;
            if (toolName?.startsWith("agent-")) {
              const agentKey =
                callAgents.get(toolCallId) ?? toolName.slice("agent-".length);
              const entries = interactionHistory[agentKey] ?? [];
              entries.push({
                input: serializePayload(callArgs.get(toolCallId)),
                output: serializePayload(result),
                timestamp: new Date().toISOString(),
              });
              interactionHistory[agentKey] = entries;
            }
          } else if (part.type === "text-delta") {
            const delta = part.payload.text;
            if (delta) fullText += delta;
          } else if (part.type === "error") {
            streamError = part.payload.error;
            break;
          }
        }

        if (streamError) {
          throw streamError instanceof Error
            ? streamError
            : new Error(String(streamError));
        }

        if (!fullText.trim()) {
          const resolvedText = await streamResult.text.catch(() => "");
          if (resolvedText?.trim()) fullText = resolvedText;
        }
      },
      { priority: "normal" },
    );

    const finalAnswer = fullText.trim() || "(Agent Network returned empty output)";
    const { delegatedAgents, interactionSummary } = summarizeInteractionHistory(
      interactionHistory,
    );
    const evaluation = await this.deps.evalsEngine.evaluateTurn({
      source: "network",
      input: params.task,
      output: finalAnswer,
      context: interactionSummary,
      modelId: resolved.modelId,
    });

    return {
      networkName: NETWORK_NAME,
      traceId,
      modelId: resolved.modelId,
      durationMs: Date.now() - startedAt,
      finalAnswer,
      delegatedAgents,
      interactionHistory,
      interactionSummary,
      evaluation,
    };
  }
}
