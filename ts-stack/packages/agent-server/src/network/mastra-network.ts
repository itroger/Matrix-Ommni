import { Agent } from "@mastra/core/agent";
import { AgentNetwork } from "@mastra/core/network";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type {
  MCPRegistry,
  ModelRouter,
  PgVectorStore,
} from "@matrix-agent/core-infra";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { EvalRunRecord, MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export interface AgentNetworkDeps {
  modelRouter: ModelRouter;
  store: PgVectorStore;
  mcpRegistry: MCPRegistry;
  ragEngine: MatrixRagEngine;
  evalsEngine: MatrixEvalsEngine;
  telemetry: MatrixTelemetry;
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

/**
 * Multi-Agent Collaboration Engine powered by native Mastra `AgentNetwork`.
 * Routes complex user goals across specialist agents (`research-agent`, `workspace-agent`,
 * `writer-agent`), records OTel trace spans, and evaluates final output via Mastra Evals.
 */
export class MatrixAgentNetworkEngine {
  private readonly deps: AgentNetworkDeps;

  constructor(deps: AgentNetworkDeps) {
    this.deps = deps;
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

  async runTask(params: {
    task: string;
    modelTier?: ModelTier;
  }): Promise<AgentNetworkRunResult> {
    const tier: ModelTier = params.modelTier ?? "cloud-fast";
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const startedAt = Date.now();

    return this.deps.telemetry.withSpan(
      "mastra.network.run",
      {
        networkName: "matrix-collaborative-network",
        modelId: resolved.modelId,
        modelTier: tier,
      },
      async (traceId) => {
        const researchAgent = new Agent({
          name: "Research Agent",
          instructions:
            "You are a specialist research agent. Use your RAG knowledge base search and long-term memory recall tools to gather accurate facts, architecture details, and user preferences relevant to the request. Return concise, factual bullet points with sources.",
          model: resolved.model,
          tools: {
            rag_search: createTool({
              id: "rag_search",
              description: "Search the local @mastra/rag pgvector knowledge base for relevant document chunks.",
              inputSchema: z.object({
                query: z.string().min(1),
                topK: z.number().int().min(1).max(10).default(5),
              }),
              execute: async ({ context }) => {
                const hits = await this.deps.ragEngine.query({
                  query: context.query,
                  topK: context.topK,
                });
                return {
                  count: hits.length,
                  chunks: hits.map((h) => ({
                    title: h.title,
                    source: h.source,
                    similarity: h.similarity,
                    content: h.content,
                  })),
                };
              },
            }),
            memory_recall: createTool({
              id: "memory_recall",
              description: "Recall relevant user profile (Working Memory) and pgvector long-term memories.",
              inputSchema: z.object({
                query: z.string().min(1),
                limit: z.number().int().min(1).max(10).default(5),
              }),
              execute: async ({ context }) => {
                const [workingMemory, hits] = await Promise.all([
                  this.deps.store.getWorkingMemory().catch(() => ""),
                  this.deps.store.semanticRecall(context.query, { limit: context.limit }).catch(() => []),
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

        const workspaceAgent = new Agent({
          name: "Workspace Agent",
          instructions:
            "You are a specialist macOS workspace & schedule agent. Use your tools to inspect current Git status, today's Apple Calendar events, and recent Apple Notes. Return factual structured status.",
          model: resolved.model,
          tools: {
            get_git_status: createTool({
              id: "get_git_status",
              description: "Inspect Git branch and working tree status for the repository.",
              inputSchema: z.object({
                workspacePath: z.string().optional(),
              }),
              execute: async ({ context }) => {
                return this.deps.mcpRegistry
                  .invokeTool(
                    "git.status",
                    context.workspacePath ? { workspacePath: context.workspacePath } : {},
                  )
                  .catch((err: unknown) => ({ ok: false, error: String(err) }));
              },
            }),
            get_calendar_today: createTool({
              id: "get_calendar_today",
              description: "Fetch today's macOS Apple Calendar events.",
              inputSchema: z.object({}),
              execute: async () => {
                return this.deps.mcpRegistry
                  .invokeTool("apple.calendar.today", {})
                  .catch((err: unknown) => ({ ok: false, error: String(err) }));
              },
            }),
            list_recent_notes: createTool({
              id: "list_recent_notes",
              description: "List recent macOS Apple Notes titles and previews.",
              inputSchema: z.object({
                limit: z.number().int().min(1).max(10).default(5),
              }),
              execute: async ({ context }) => {
                return this.deps.mcpRegistry
                  .invokeTool("apple.notes.list", { limit: context.limit })
                  .catch((err: unknown) => ({ ok: false, error: String(err) }));
              },
            }),
          },
        });

        const writerAgent = new Agent({
          name: "Writer Agent",
          instructions:
            "You are a specialist technical writer and synthesizer. Given facts gathered by other agents, synthesize a clear, well-structured Chinese Markdown deliverable with actionable priorities and concise formatting.",
          model: resolved.model,
        });

        const network = new AgentNetwork({
          name: "matrix-collaborative-network",
          agents: [researchAgent, workspaceAgent, writerAgent],
          model: resolved.model,
          instructions: [
            "You are the routing coordinator of Matrix Agent Network.",
            "Analyze the user's goal and delegate subtasks to the most suitable specialist agents using the `transmit` tool:",
            "- Use `Research Agent` for knowledge base / architecture docs / user memory lookups.",
            "- Use `Workspace Agent` for live Git status, Calendar events, or Apple Notes.",
            "- Use `Writer Agent` to polish or structure complex deliverables when needed.",
            "After gathering the necessary specialist outputs, provide a clear, concise final answer in Chinese.",
          ].join("\n"),
        });

        const response = await this.deps.modelRouter.executeWithGuard(
          resolved,
          `mastra:network:${traceId.slice(0, 8)}`,
          async () => network.generate(params.task),
          { priority: "normal" },
        );

        const finalAnswer = response.text?.trim() || "(Agent Network returned empty output)";
        const interactionHistory = network.getAgentInteractionHistory();
        const interactionSummary = network.getAgentInteractionSummary();
        const delegatedAgents = Object.keys(interactionHistory).filter(
          (k) => (interactionHistory[k]?.length ?? 0) > 0,
        );

        const evaluation = await this.deps.evalsEngine.evaluateTurn({
          source: "network",
          input: params.task,
          output: finalAnswer,
          context: interactionSummary,
          modelId: resolved.modelId,
        });

        return {
          networkName: "matrix-collaborative-network",
          traceId,
          modelId: resolved.modelId,
          durationMs: Date.now() - startedAt,
          finalAnswer,
          delegatedAgents,
          interactionHistory,
          interactionSummary,
          evaluation,
        };
      },
    );
  }
}
