import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { createTool } from "@mastra/core/tools";
import { trace } from "@opentelemetry/api";
import { z } from "zod";
import type {
  ModelRouter,
  PgVectorStore,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import type {
  AgentNetworkStreamEvent,
  ModelTier,
} from "@matrix-agent/shared-types";
import type { EvalRunRecord, MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";

export interface AgentNetworkDeps {
  modelRouter: ModelRouter;
  store: PgVectorStore;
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

export interface AgentNetworkStreamHandle {
  networkName: string;
  modelId: string;
  stream: AsyncIterable<AgentNetworkStreamEvent>;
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

function extractSubagentOutputDelta(output: unknown): string | null {
  if (typeof output === "string") {
    return output.length > 0 ? output : null;
  }
  if (!output || typeof output !== "object") return null;
  const record = output as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  const payload =
    record.payload && typeof record.payload === "object"
      ? (record.payload as Record<string, unknown>)
      : null;

  if (type === "text-delta" && payload && typeof payload.text === "string") {
    return payload.text.length > 0 ? payload.text : null;
  }
  if (typeof record.text === "string" && record.text.length > 0) {
    return record.text;
  }
  if (payload && typeof payload.output === "object" && payload.output !== null) {
    return extractSubagentOutputDelta(payload.output);
  }
  return null;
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

async function* iterateReadable<T>(readable: ReadableStream<T>): AsyncGenerator<T> {
  const reader = readable.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      yield value;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Already closed or errored
    }
    reader.releaseLock();
  }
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
    const ctx = new RequestContext<NetworkRequestContextValues>();
    ctx.set("resolved", resolved);
    ctx.set("tier", tier);
    return ctx;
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
    }) =>
      requestContext?.get("resolved")?.model ??
      this.deps.modelRouter.resolve("local", "chat").model;

    const ragTools: Record<string, any> = {
      rag_search: createTool({
        id: "rag_search",
        description:
          "Search the local @mastra/rag pgvector knowledge base using hybrid or GraphRAG retrieval with optional rerank() reranking.",
        inputSchema: z.object({
          query: z.string().min(1),
          topK: z.number().int().min(1).max(10).default(5),
          mode: z.enum(["hybrid", "graph"]).default("hybrid"),
          rerank: z.boolean().default(true),
        }),
        execute: async (context, execCtx) => {
          const tier =
            (execCtx?.requestContext?.get("tier") as ModelTier | undefined) ?? "local";
          const hits = await this.deps.ragEngine.query({
            query: context.query,
            topK: context.topK,
            mode: context.mode,
            rerank: context.rerank,
            modelTier: tier,
          });
          return {
            mode: context.mode,
            reranked: context.rerank,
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
    };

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
        "You are a specialist research agent. Use your RAG knowledge base tools (`rag_search`, `rag_vector_query`, `rag_graph_query`) and long-term memory recall tool (`memory_recall`) to gather accurate facts, architecture details, and user preferences relevant to the request. Return concise, factual bullet points with sources.",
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

    const workspaceAgent = new Agent<any, any, any, NetworkRequestContextValues>({
      id: "workspace-agent",
      name: "Workspace Agent",
      description:
        "Inspects live macOS workspace state: Git status, today's Apple Calendar events, and recent Apple Notes. Use for live Git status, Calendar events, or Apple Notes.",
      instructions:
        "You are a specialist macOS workspace & schedule agent. Use your tools to inspect current Git status, today's Apple Calendar events, and recent Apple Notes. Return factual structured status.",
      model: resolveModelFromContext,
      tools: {
        get_git_status: createTool({
          id: "get_git_status",
          description: "Inspect Git branch and working tree status for the repository.",
          inputSchema: z.object({
            workspacePath: z.string().optional(),
          }),
          execute: async (context) => {
            return this.deps.mcpHub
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
            return this.deps.mcpHub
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
          execute: async (context) => {
            return this.deps.mcpHub
              .invokeTool("apple.notes.list", { limit: context.limit })
              .catch((err: unknown) => ({ ok: false, error: String(err) }));
          },
        }),
      },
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
    const startedAt = Date.now();
    const traceId = resolveNetworkTraceId();
    const requestContext = this.createNetworkRequestContext(resolved, tier);
    const { supervisor } = this.getOrCreateAgentSuite();

    const response = await this.deps.modelRouter.executeWithGuard(
      resolved,
      `mastra:network:${traceId.slice(0, 8)}`,
      async () => supervisor.generate(params.task, { maxSteps: 12, requestContext }),
      { priority: "normal" },
    );

    const finalAnswer = response.text?.trim() || "(Agent Network returned empty output)";

    // Rebuild an interaction history from the supervisor's delegation tool
    // calls/results (successor of `AgentNetwork.getAgentInteractionHistory()`).
    const callArgs = new Map<string, unknown>();
    for (const call of response.toolCalls ?? []) {
      if (call.payload?.toolName?.startsWith("agent-")) {
        callArgs.set(call.payload.toolCallId, call.payload.args);
      }
    }
    const interactionHistory: AgentNetworkRunResult["interactionHistory"] = {};
    for (const toolResult of response.toolResults ?? []) {
      const { toolName, toolCallId, result } = toolResult.payload;
      if (!toolName?.startsWith("agent-")) continue;
      const agentKey = toolName.slice("agent-".length);
      const args = callArgs.get(toolCallId);
      const entries = interactionHistory[agentKey] ?? [];
      entries.push({
        input: serializePayload(args),
        output: serializePayload(result),
        timestamp: new Date().toISOString(),
      });
      interactionHistory[agentKey] = entries;
    }
    const { delegatedAgents, interactionSummary } =
      summarizeInteractionHistory(interactionHistory);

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

  /**
   * Executes the Agent Network via `supervisor.stream()` and yields live
   * `AgentNetworkStreamEvent` frames (delegation calls/deltas/results,
   * reasoning/text deltas, step lifecycle, and the final evaluated
   * `AgentNetworkRunResult`).
   */
  async streamTask(params: {
    task: string;
    modelTier?: ModelTier;
    signal?: AbortSignal;
  }): Promise<AgentNetworkStreamHandle> {
    const tier: ModelTier = params.modelTier ?? "cloud-fast";
    const resolved = this.deps.modelRouter.resolve(tier, "chat");
    const requestContext = this.createNetworkRequestContext(resolved, tier);
    const { supervisor } = this.getOrCreateAgentSuite();
    const startedAt = Date.now();

    const internalAbort = new AbortController();
    const onExternalAbort = () => internalAbort.abort(params.signal?.reason);
    if (params.signal) {
      if (params.signal.aborted) {
        internalAbort.abort(params.signal.reason);
      } else {
        params.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const readable = new ReadableStream<AgentNetworkStreamEvent>({
      start: async (controller) => {
        let closed = false;
        const emit = (event: AgentNetworkStreamEvent) => {
          if (closed || internalAbort.signal.aborted) return;
          try {
            controller.enqueue(event);
          } catch {
            closed = true;
          }
        };
        const close = () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // Already closed
          }
        };

        try {
          const traceId = resolveNetworkTraceId();
          const now = () => new Date().toISOString();
          emit({
            type: "network-start",
            traceId,
            networkName: NETWORK_NAME,
            modelId: resolved.modelId,
            timestamp: now(),
          });

          const callArgs = new Map<string, unknown>();
          const callAgents = new Map<string, string>();
          const interactionHistory: AgentNetworkRunResult["interactionHistory"] = {};
          let fullText = "";
          let stepIndex = 0;

          try {
            await this.deps.modelRouter.executeWithGuard(
              resolved,
              `mastra:network:stream:${traceId.slice(0, 8)}`,
              async () => {
                const streamResult = await supervisor.stream(params.task, {
                  maxSteps: 12,
                  requestContext,
                  abortSignal: internalAbort.signal,
                });

                let streamError: unknown = null;
                for await (const part of streamResult.fullStream) {
                  if (internalAbort.signal.aborted) break;

                  if (part.type === "step-start") {
                    stepIndex += 1;
                    emit({
                      type: "step-start",
                      traceId,
                      networkName: NETWORK_NAME,
                      stepIndex,
                      timestamp: now(),
                    });
                  } else if (part.type === "tool-call") {
                    const { toolName, toolCallId, args } = part.payload;
                    if (toolName?.startsWith("agent-")) {
                      const agentKey = toolName.slice("agent-".length);
                      callArgs.set(toolCallId, args);
                      callAgents.set(toolCallId, agentKey);
                      emit({
                        type: "agent-delegation-start",
                        traceId,
                        networkName: NETWORK_NAME,
                        agent: agentKey,
                        toolCallId,
                        input: serializePayload(args),
                        timestamp: now(),
                      });
                    }
                  } else if (part.type === "tool-output") {
                    const payload = part.payload as {
                      toolCallId?: string;
                      toolName?: string;
                      output?: unknown;
                    };
                    const toolCallId = payload.toolCallId;
                    const agentKey =
                      (toolCallId ? callAgents.get(toolCallId) : undefined) ??
                      (payload.toolName?.startsWith("agent-")
                        ? payload.toolName.slice("agent-".length)
                        : undefined);
                    const delta = extractSubagentOutputDelta(payload.output);
                    if (agentKey && delta) {
                      emit({
                        type: "agent-delegation-delta",
                        traceId,
                        networkName: NETWORK_NAME,
                        agent: agentKey,
                        toolCallId,
                        delta,
                        timestamp: now(),
                      });
                    }
                  } else if (part.type === "tool-result") {
                    const { toolName, toolCallId, result } = part.payload;
                    if (toolName?.startsWith("agent-")) {
                      const agentKey =
                        callAgents.get(toolCallId) ?? toolName.slice("agent-".length);
                      const serializedInput = serializePayload(callArgs.get(toolCallId));
                      const serializedOutput = serializePayload(result);
                      const timestamp = now();
                      const entries = interactionHistory[agentKey] ?? [];
                      entries.push({
                        input: serializedInput,
                        output: serializedOutput,
                        timestamp,
                      });
                      interactionHistory[agentKey] = entries;
                      emit({
                        type: "agent-delegation-finish",
                        traceId,
                        networkName: NETWORK_NAME,
                        agent: agentKey,
                        toolCallId,
                        output: serializedOutput,
                        timestamp,
                      });
                    }
                  } else if (part.type === "reasoning-delta") {
                    const delta = part.payload.text;
                    if (delta) {
                      emit({
                        type: "reasoning-delta",
                        traceId,
                        networkName: NETWORK_NAME,
                        delta,
                        timestamp: now(),
                      });
                    }
                  } else if (part.type === "text-delta") {
                    const delta = part.payload.text;
                    if (delta) {
                      fullText += delta;
                      emit({
                        type: "text-delta",
                        traceId,
                        networkName: NETWORK_NAME,
                        delta,
                        timestamp: now(),
                      });
                    }
                  } else if (part.type === "step-finish") {
                    const payload = part.payload as {
                      stepResult?: { reason?: string };
                    };
                    emit({
                      type: "step-finish",
                      traceId,
                      networkName: NETWORK_NAME,
                      stepIndex,
                      finishReason: payload.stepResult?.reason,
                      timestamp: now(),
                    });
                  } else if (part.type === "error") {
                    if (!internalAbort.signal.aborted) {
                      streamError = part.payload.error;
                    }
                    break;
                  }
                }

                if (streamError) {
                  throw streamError instanceof Error
                    ? streamError
                    : new Error(String(streamError));
                }

                if (!internalAbort.signal.aborted && !fullText.trim()) {
                  const resolvedText = await streamResult.text.catch(() => "");
                  if (resolvedText?.trim()) {
                    fullText = resolvedText;
                  }
                }
              },
              { priority: "normal" },
            );

            if (internalAbort.signal.aborted) {
              return;
            }

            const finalAnswer = fullText.trim() || "(Agent Network returned empty output)";
            const { delegatedAgents, interactionSummary } =
              summarizeInteractionHistory(interactionHistory);

            const evaluation = await this.deps.evalsEngine.evaluateTurn({
              source: "network",
              input: params.task,
              output: finalAnswer,
              context: interactionSummary,
              modelId: resolved.modelId,
            });

            const result: AgentNetworkRunResult = {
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

            emit({
              type: "network-result",
              traceId,
              networkName: NETWORK_NAME,
              modelId: resolved.modelId,
              result,
              timestamp: now(),
            });
          } catch (err) {
            if (!internalAbort.signal.aborted) {
              emit({
                type: "network-error",
                traceId,
                networkName: NETWORK_NAME,
                modelId: resolved.modelId,
                error: err instanceof Error ? err.message : String(err),
                timestamp: now(),
              });
            }
            throw err;
          }
        } catch {
          // Error already emitted as `network-error` event
        } finally {
          if (params.signal) {
            params.signal.removeEventListener("abort", onExternalAbort);
          }
          close();
        }
      },
      cancel: () => {
        internalAbort.abort();
      },
    });

    return {
      networkName: NETWORK_NAME,
      modelId: resolved.modelId,
      stream: iterateReadable(readable),
    };
  }
}
