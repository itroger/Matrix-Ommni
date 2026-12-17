import type { Mastra } from "@mastra/core";
import { createTool, type Tool } from "@mastra/core/tools";
import type { ModelTier } from "@matrix-agent/shared-types";
import { z } from "zod";
import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import { wrapToolModelOutput } from "../../mastra/compat/token-limiter.ts";
import type { MatrixMCPHub } from "../../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../../memory/mastra-memory.ts";
import type { MatrixAgentNetworkEngine } from "../../network/mastra-network.ts";
import type { MatrixRagEngine } from "../../rag/mastra-rag.ts";
import { resumeMastraWorkflow, startMastraWorkflow } from "../../workflows/shared.ts";

/**
 * Inline payload strings larger than this are stripped from the value returned
 * to the model. Base64 images are megabytes; the transcript and the UI still
 * receive the full payload via tool-part SSE events, only the model's context
 * is protected. Textual tool results under this size pass through untouched.
 */
const MAX_INLINE_TOOL_RESULT_CHARS = 4096;

/**
 * Condenses a tool result before it re-enters the model's context. Binary
 * payloads (base64 images from image.generate / image.edit) are replaced with
 * a note pointing at the saved file; everything else is returned as-is.
 */
export function condenseToolResultForModel(result: unknown): unknown {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return result;
  }
  const record = result as Record<string, unknown>;
  const data = record.data;
  if (typeof data !== "string" || data.length <= MAX_INLINE_TOOL_RESULT_CHARS) {
    return result;
  }
  const { data: _omitted, ...rest } = record;
  return {
    ...rest,
    note:
      `Inline payload (${String(record.mimeType ?? "binary")}, ${data.length} chars) omitted from this tool result for the model; ` +
      `the image was saved${typeof rest.path === "string" ? ` to ${rest.path}` : ""} and rendered to the user directly.`,
  };
}

/**
 * Returns cached native Mastra `Tool`s from `MatrixMCPHub` with native
 * `requireApproval` flags and `toModelOutput` condensing — no per-turn
 * `createTool()` re-wrapping.
 */
export function getMCPCoreTools(mcpHub: MatrixMCPHub): Record<string, Tool<any, any, any, any>> {
  if (typeof mcpHub.getAgentTools === "function") {
    return mcpHub.getAgentTools({
      toModelOutput: (result) => wrapToolModelOutput(condenseToolResultForModel(result)),
    });
  }
  return {};
}

export interface ToolPartEmitter {
  emitToolStarted(
    sessionId: string,
    callId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): void;
  emitToolResult(
    sessionId: string,
    callId: string,
    toolName: string,
    ok: boolean,
    result: unknown,
  ): void;
  deleteToolPart(sessionId: string, callId: string): void;
}

export interface ChatToolsDeps {
  memoryEngine: MatrixMemoryEngine;
  /** Shared unified Mastra instance used to start/resume registered workflows. */
  mastra?: Mastra;
  ragEngine?: MatrixRagEngine;
  networkEngine?: MatrixAgentNetworkEngine;
  toolEmitter: ToolPartEmitter;
}

export function buildMastraChatTools(
  deps: ChatToolsDeps,
  params: {
    sessionId: string;
    modelTier: ModelTier;
    deadline?: TurnDeadline;
  },
): Record<string, Tool<any, any, any, any>> {
  const { sessionId, modelTier, deadline } = params;
  const emitCall = (toolName: string, args: Record<string, unknown>) => {
    const callId = crypto.randomUUID();
    deps.toolEmitter.emitToolStarted(sessionId, callId, toolName, args);
    return callId;
  };
  const emitResult = (callId: string, toolName: string, ok: boolean, result: unknown) => {
    deps.toolEmitter.emitToolResult(sessionId, callId, toolName, ok, result);
  };
  const cleanupToolPart = (callId: string) => {
    deps.toolEmitter.deleteToolPart(sessionId, callId);
  };

  return {
    memory_save_fact: createTool({
      id: "memory_save_fact",
      description:
        "Persist an important fact, preference, or decision into @mastra/memory long-term pgvector semantic memory.",
      inputSchema: z.object({
        content: z.string().min(1).describe("Concise fact or decision to remember"),
        kind: z.enum(["fact", "preference", "decision", "summary"]).default("fact"),
        importance: z.number().min(0).max(1).default(0.7),
      }),
      execute: async (context) => {
        const callId = emitCall("memory.save_fact", {
          kind: context.kind,
          content: context.content.slice(0, 80),
        });
        try {
          const saved = await deps.memoryEngine.saveContextNote({
            sessionId,
            sourceMode: "chat",
            kind: context.kind,
            content: context.content,
            importance: context.importance,
          });
          const out = { ok: true, id: saved.id };
          emitResult(callId, "memory.save_fact", true, out);
          return out;
        } catch (err) {
          const out = { ok: false, error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "memory.save_fact", false, out);
          return out;
        }
      },
    }),

    memory_recall: createTool({
      id: "memory_recall",
      description:
        "Search @mastra/memory long-term pgvector semantic memory across past threads for relevant facts, preferences, or decisions.",
      inputSchema: z.object({
        query: z.string().min(1).describe("Natural language search query"),
        limit: z.number().int().min(1).max(15).default(6),
      }),
      execute: async (context) => {
        const callId = emitCall("memory.recall", { query: context.query });
        try {
          const hits = await deps.memoryEngine.recallSemantic(context.query, {
            threadId: sessionId,
            topK: context.limit,
            threshold: 0.08,
          });
          const out = {
            count: hits.length,
            memories: hits.map((h) => ({
              kind: h.kind,
              content: h.content,
              threadId: h.threadId,
              createdAt: h.createdAt,
            })),
          };
          emitResult(callId, "memory.recall", true, out);
          return out;
        } catch (err) {
          const out = { ok: false, error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "memory.recall", false, out);
          return out;
        }
      },
    }),

    workflow_run_daily_briefing: createTool({
      id: "workflow_run_daily_briefing",
      description:
        "Run the Mastra Daily Briefing workflow (gathers Calendar, Notes, Working Memory & Git, drafts briefing, and suspends for confirmation before saving to Apple Notes). Saving always requires explicit human approval.",
      inputSchema: z.object({}),
      execute: async () => {
        const callId = emitCall("workflow.daily-briefing", {});
        if (!deps.mastra) {
          const out = { error: "Workflow engine not initialized" };
          emitResult(callId, "workflow.daily-briefing", false, out);
          return out;
        }
        deadline?.suspend();
        try {
          const res = await startMastraWorkflow(deps.mastra, "daily-briefing", {
            modelTier,
          });
          emitResult(callId, "workflow.daily-briefing", true, res);
          return res;
        } catch (err) {
          const out = { error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "workflow.daily-briefing", false, out);
          return out;
        } finally {
          cleanupToolPart(callId);
          deadline?.resume();
        }
      },
    }),

    workflow_resume_daily_briefing: createTool({
      id: "workflow_resume_daily_briefing",
      description:
        "Resume a suspended Daily Briefing workflow run. Protected by Mastra native requireApproval.",
      requireApproval: true,
      inputSchema: z.object({
        runId: z.string().min(1),
        approved: z.boolean(),
        customTitle: z.string().optional(),
      }),
      execute: async (context) => {
        const callId = emitCall("workflow.daily-briefing.resume", {
          runId: context.runId,
          approved: context.approved,
        });
        if (!deps.mastra) {
          const out = { error: "Workflow engine not initialized" };
          emitResult(callId, "workflow.daily-briefing.resume", false, out);
          return out;
        }
        deadline?.suspend();
        try {
          const res = await resumeMastraWorkflow(
            deps.mastra,
            "daily-briefing",
            context.runId,
            "approval-gate",
            { approved: context.approved, customTitle: context.customTitle },
          );
          emitResult(callId, "workflow.daily-briefing.resume", true, res);
          return res;
        } catch (err) {
          const out = { error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "workflow.daily-briefing.resume", false, out);
          return out;
        } finally {
          cleanupToolPart(callId);
          deadline?.resume();
        }
      },
    }),

    workflow_run_workspace_audit: createTool({
      id: "workflow_run_workspace_audit",
      description:
        "Run the Mastra Workspace Audit workflow to inspect repository structure, Git status, and README and produce an architecture audit report.",
      inputSchema: z.object({
        workspacePath: z.string().optional(),
      }),
      execute: async (context) => {
        const callId = emitCall("workflow.workspace-audit", {
          workspacePath: context.workspacePath ?? "default",
        });
        if (!deps.mastra) {
          const out = { error: "Workflow engine not initialized" };
          emitResult(callId, "workflow.workspace-audit", false, out);
          return out;
        }
        deadline?.suspend();
        try {
          const res = await startMastraWorkflow(deps.mastra, "workspace-audit", {
            workspacePath: context.workspacePath,
            modelTier,
          });
          emitResult(callId, "workflow.workspace-audit", true, res);
          return res;
        } catch (err) {
          const out = { error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "workflow.workspace-audit", false, out);
          return out;
        } finally {
          cleanupToolPart(callId);
          deadline?.resume();
        }
      },
    }),

    rag_ingest_path: createTool({
      id: "rag_ingest_path",
      description:
        "Index a local file or directory (Markdown, docs, code, JSON, etc.) into the @mastra/rag pgvector knowledge base, with optional LLM metadata extraction (title, summary, keywords, Q&A).",
      inputSchema: z.object({
        path: z.string().min(1).describe("Absolute path to a local file or directory"),
        recursive: z.boolean().default(true),
        maxFiles: z.number().int().min(1).max(200).default(50),
        extract: z
          .boolean()
          .default(false)
          .describe(
            "Enable LLM metadata extraction (title, summary, keywords, Q&A pairs) during MDocument chunking",
          ),
      }),
      execute: async (context) => {
        const callId = emitCall("rag.ingest_path", {
          path: context.path,
          recursive: context.recursive,
          extract: context.extract,
        });
        if (!deps.ragEngine) {
          const out = { error: "RAG engine not initialized" };
          emitResult(callId, "rag.ingest_path", false, out);
          return out;
        }
        deadline?.suspend();
        try {
          const res = await deps.ragEngine.ingestPath({
            targetPath: context.path,
            recursive: context.recursive,
            maxFiles: context.maxFiles,
            extract: context.extract
              ? { title: true, summary: true, keywords: true, questions: true, modelTier }
              : undefined,
          });
          emitResult(callId, "rag.ingest_path", true, {
            indexedCount: res.indexedCount,
            skippedCount: res.skippedCount,
            failedCount: res.failedCount,
            totalChunks: res.totalChunks,
          });
          return res;
        } catch (err) {
          const out = { error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "rag.ingest_path", false, out);
          return out;
        } finally {
          cleanupToolPart(callId);
          deadline?.resume();
        }
      },
    }),

    rag_list_documents: createTool({
      id: "rag_list_documents",
      description:
        "List documents currently indexed in the local @mastra/rag pgvector knowledge base along with total chunk counts.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(30),
      }),
      execute: async (context) => {
        const callId = emitCall("rag.list_documents", { limit: context.limit });
        if (!deps.ragEngine) {
          const out = { error: "RAG engine not initialized" };
          emitResult(callId, "rag.list_documents", false, out);
          return out;
        }
        try {
          const [stats, docs] = await Promise.all([
            deps.ragEngine.getStats(),
            deps.ragEngine.listDocuments(context.limit),
          ]);
          const out = {
            stats,
            documents: docs.map((d) => ({
              id: d.id,
              title: d.title,
              source: d.source,
              docType: d.docType,
              chunkCount: d.chunkCount,
              updatedAt: d.updatedAt,
            })),
          };
          emitResult(callId, "rag.list_documents", true, out);
          return out;
        } catch (err) {
          const out = { error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "rag.list_documents", false, out);
          return out;
        }
      },
    }),

    network_collaborate: createTool({
      id: "network_collaborate",
      description:
        "Delegate a complex task to the Mastra Agent Network (Research Agent + Workspace Agent + Writer Agent) for multi-agent collaboration with OTel tracing and automatic quality evaluation.",
      inputSchema: z.object({
        task: z
          .string()
          .min(1)
          .describe("Detailed collaborative goal for the specialist agent network"),
      }),
      execute: async (context) => {
        const callId = emitCall("network.collaborate", {
          task: context.task.slice(0, 120),
        });
        if (!deps.networkEngine) {
          const out = { error: "Agent Network engine not initialized" };
          emitResult(callId, "network.collaborate", false, out);
          return out;
        }
        deadline?.suspend();
        try {
          const res = await deps.networkEngine.runTask({
            task: context.task,
            modelTier,
          });
          emitResult(callId, "network.collaborate", true, {
            delegatedAgents: res.delegatedAgents,
            durationMs: res.durationMs,
            overallScore: res.evaluation.scores.overall,
          });
          return {
            finalAnswer: res.finalAnswer,
            delegatedAgents: res.delegatedAgents,
            durationMs: res.durationMs,
            evalScores: res.evaluation.scores,
            traceId: res.traceId,
          };
        } catch (err) {
          const out = { error: err instanceof Error ? err.message : String(err) };
          emitResult(callId, "network.collaborate", false, out);
          return out;
        } finally {
          cleanupToolPart(callId);
          deadline?.resume();
        }
      },
    }),
    ...buildNativeRagTools(deps.ragEngine, modelTier),
  };
}

function buildNativeRagTools(
  ragEngine: MatrixRagEngine | undefined,
  modelTier: ModelTier,
): Record<string, any> {
  if (!ragEngine) return {};
  const tools: Record<string, any> = {};
  try {
    if (typeof ragEngine.createVectorQueryTool === "function") {
      tools.rag_vector_query = ragEngine.createVectorQueryTool({
        id: "rag_vector_query",
        enableFilter: true,
        includeSources: true,
        rerank: true,
        modelTier,
      });
    }
    if (typeof ragEngine.createGraphRAGTool === "function") {
      tools.rag_graph_query = ragEngine.createGraphRAGTool({
        id: "rag_graph_query",
        includeSources: true,
      });
    }
  } catch {
    // Gracefully omit when ragEngine is constructed without an embedder (e.g. unit tests)
  }
  return tools;
}
