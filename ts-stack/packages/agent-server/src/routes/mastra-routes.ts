import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { PgVectorStore } from "@matrix-agent/core-infra";
import {
  EvalsBatchRequestSchema,
  EvalsRunRequestSchema,
  NetworkRunRequestSchema,
  RagIngestRequestSchema,
  RagQueryRequestSchema,
  ResumeWorkflowRequestSchema,
  RunWorkflowRequestSchema,
  UpsertWorkingMemoryRequestSchema,
  VoiceTtsRequestSchema,
} from "@matrix-agent/shared-types";
import type { MastraChatEngine } from "../engines/mastra-engine.ts";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixGuardrailsEngine } from "../guardrails/mastra-guardrails.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixObservability } from "../observability/mastra-observability.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import { adaptVNextChunk, type VNextStreamFormat } from "../streaming/vnext-stream.ts";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";
import { streamToBuffer, type MatrixVoiceEngine } from "../voice/mastra-voice.ts";
import { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";

const GuardrailCheckRequestSchema = z.object({
  phase: z.enum(["input", "output"]).default("input"),
  text: z.string().min(1).max(100_000),
  presets: z.array(z.enum(["pii", "secrets", "urls"])).optional(),
  strategy: z.enum(["off", "warn", "redact", "block"]).optional(),
  includeLLM: z.boolean().optional(),
  sessionId: z.string().trim().min(1).optional(),
});

const RunScorerRequestSchema = z.object({
  input: z.string().min(1).max(100_000),
  output: z.string().min(1).max(100_000),
  groundTruth: z.string().max(100_000).optional(),
  context: z.union([z.string(), z.array(z.string())]).optional(),
  sourceText: z.string().max(100_000).optional(),
  referenceTone: z.string().max(500).optional(),
});

const AgentVNextStreamRequestSchema = z.object({
  prompt: z.string().trim().min(1).max(100_000),
  instructions: z.string().max(20_000).optional(),
  modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).optional(),
  localModelId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  enableTools: z.boolean().optional(),
  maxSteps: z.number().int().min(1).max(10).optional(),
  format: z.enum(["mastra", "aisdk-v5", "ui-message"]).default("mastra"),
  smooth: z
    .union([
      z.boolean(),
      z.object({
        delayInMs: z.number().int().min(0).max(200).nullable().optional(),
        chunking: z.enum(["word", "line"]).optional(),
      }),
    ])
    .optional(),
  cacheForReplay: z.boolean().optional(),
  disableGuardrails: z.boolean().optional(),
  outputSchema: z.record(z.unknown()).optional(),
  structuredInstructions: z.string().max(10_000).optional(),
  jsonPromptInjection: z.union([z.boolean(), z.enum(["system", "inline", "auto"])]).optional(),
  errorStrategy: z.enum(["strict", "warn", "fallback"]).optional(),
  fallbackValue: z.unknown().optional(),
});

const AgentStructuredOutputRequestSchema = z.object({
  prompt: z.string().trim().min(1).max(100_000),
  /** JSON Schema object describing the expected structured output. */
  outputSchema: z.record(z.unknown()),
  instructions: z.string().max(20_000).optional(),
  structuredInstructions: z.string().max(10_000).optional(),
  modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).optional(),
  localModelId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  enableTools: z.boolean().optional(),
  maxSteps: z.number().int().min(1).max(10).optional(),
  jsonPromptInjection: z.union([z.boolean(), z.enum(["system", "inline", "auto"])]).optional(),
  errorStrategy: z.enum(["strict", "warn", "fallback"]).optional(),
  fallbackValue: z.unknown().optional(),
});

const ScoreTracesRequestSchema = z.object({
  scorerId: z.string().trim().min(1),
  targets: z
    .array(
      z.object({
        traceId: z.string().trim().min(1),
        spanId: z.string().trim().min(1).optional(),
        datasetItemId: z.string().trim().min(1).optional(),
      }),
    )
    .min(1)
    .max(100),
  mode: z.enum(["batch", "workflow"]).default("batch"),
  batchId: z.string().trim().min(1).optional(),
  datasetId: z.string().trim().min(1).optional(),
  concurrency: z.number().int().min(1).max(10).optional(),
});

export interface MastraRoutesDeps {
  store: PgVectorStore;
  memoryEngine?: MatrixMemoryEngine;
  mastraEngine?: MastraChatEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
  workflowEngine: MatrixWorkflowEngine;
  ragEngine: MatrixRagEngine;
  networkEngine: MatrixAgentNetworkEngine;
  evalsEngine: MatrixEvalsEngine;
  telemetry: MatrixTelemetry;
  observability?: MatrixObservability;
  voiceEngine?: MatrixVoiceEngine;
}

/**
 * Registers all Mastra native capability REST routes:
 * - Memory (`/api/v1/memory/*`)
 * - Workflows (`/api/v1/workflows/*`)
 * - RAG Knowledge Base (`/api/v1/rag/*`)
 * - Agent Network (`/api/v1/network/*`)
 * - Evals (`/api/v1/evals/*`)
 * - OpenTelemetry Traces (`/api/v1/telemetry/traces`)
 */
export function registerMastraRoutes(app: Hono, deps: MastraRoutesDeps): void {
  const {
    store,
    memoryEngine,
    mastraEngine,
    guardrailsEngine,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    telemetry,
    observability,
    voiceEngine,
  } = deps;

  // ---------------------------------------------------------------------------
  // Mastra Structured Output (Agent.generate / Agent.stream on singleton Mastra)
  // ---------------------------------------------------------------------------
  if (mastraEngine) {
    app.post("/api/v1/agent/generate", async (c) => {
      const parsed = AgentStructuredOutputRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
      }

      const body = parsed.data;
      const session = body.sessionId ? await store.getSession(body.sessionId) : null;
      if (body.sessionId && !session) {
        return c.json({ error: `Session "${body.sessionId}" not found` }, 404);
      }

      try {
        const result = await mastraEngine.generateStructured({
          prompt: body.prompt,
          output: body.outputSchema,
          instructions: body.instructions,
          structuredInstructions: body.structuredInstructions,
          modelTier: body.modelTier,
          localModelId: body.localModelId,
          session: session ?? undefined,
          enableTools: body.enableTools,
          maxSteps: body.maxSteps,
          jsonPromptInjection: body.jsonPromptInjection,
          errorStrategy: body.errorStrategy,
          fallbackValue: body.fallbackValue as Record<string, unknown> | undefined,
          signal: c.req.raw.signal,
        });
        return c.json(result);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/v1/agent/stream", async (c) => {
      const parsed = AgentStructuredOutputRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
      }

      const body = parsed.data;
      const session = body.sessionId ? await store.getSession(body.sessionId) : null;
      if (body.sessionId && !session) {
        return c.json({ error: `Session "${body.sessionId}" not found` }, 404);
      }

      const abortController = new AbortController();
      const onReqAbort = () => abortController.abort();
      c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });

      let handle: Awaited<ReturnType<MastraChatEngine["streamStructured"]>>;
      try {
        handle = await mastraEngine.streamStructured({
          prompt: body.prompt,
          output: body.outputSchema,
          instructions: body.instructions,
          structuredInstructions: body.structuredInstructions,
          modelTier: body.modelTier,
          localModelId: body.localModelId,
          session: session ?? undefined,
          enableTools: body.enableTools,
          maxSteps: body.maxSteps,
          jsonPromptInjection: body.jsonPromptInjection,
          errorStrategy: body.errorStrategy,
          fallbackValue: body.fallbackValue as Record<string, unknown> | undefined,
          signal: abortController.signal,
        });
      } catch (err) {
        c.req.raw.signal.removeEventListener("abort", onReqAbort);
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }

      return streamSSE(c, async (sse) => {
        sse.onAbort(() => {
          abortController.abort();
        });
        try {
          for await (const partial of handle.objectStream) {
            if (abortController.signal.aborted) break;
            await sse.writeSSE({
              event: "object-delta",
              data: JSON.stringify({ object: partial }),
            });
          }
          if (!abortController.signal.aborted) {
            const [object, text, usage] = await Promise.all([
              handle.object,
              handle.text,
              handle.usage,
            ]);
            await sse.writeSSE({
              event: "object-complete",
              data: JSON.stringify({
                object,
                text,
                modelId: handle.modelId,
                provider: handle.provider,
                usage,
              }),
            });
          }
        } catch (err) {
          if (!abortController.signal.aborted) {
            await sse.writeSSE({
              event: "error",
              data: JSON.stringify({
                message: err instanceof Error ? err.message : String(err),
              }),
            });
          }
        } finally {
          c.req.raw.signal.removeEventListener("abort", onReqAbort);
        }
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Mastra Memory (@mastra/memory — Working Memory, Semantic Recall, Threads, Processors)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/memory/status", (c) => {
    if (!memoryEngine) {
      return c.json({ error: "@mastra/memory engine is not configured" }, 503);
    }
    return c.json(memoryEngine.getStatus());
  });

  app.get("/api/v1/memory/working", async (c) => {
    if (memoryEngine) {
      const [workingMemory, template, recent] = await Promise.all([
        memoryEngine.getWorkingMemory().catch(() => ""),
        memoryEngine.getWorkingMemoryTemplate().catch(() => null),
        memoryEngine.listRecentMessages({ limit: 20 }).catch(() => []),
      ]);
      return c.json({
        content: workingMemory,
        workingMemory,
        template: template?.content ?? null,
        scope: "resource",
        recentCount: recent.length,
        recent,
      });
    }
    const [workingMemory, recent] = await Promise.all([
      store.getWorkingMemory(),
      store.listRecentMemories({ limit: 20 }),
    ]);
    return c.json({
      content: workingMemory,
      workingMemory,
      recentCount: recent.length,
      recent,
    });
  });

  app.put("/api/v1/memory/working", async (c) => {
    const parsed = UpsertWorkingMemoryRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    if (memoryEngine) {
      const saved = await memoryEngine.updateWorkingMemory(parsed.data.content);
      return c.json({
        saved: true,
        id: saved.resourceId,
        workingMemory: saved.workingMemory,
        resourceId: saved.resourceId,
        threadId: saved.threadId,
      });
    }
    const saved = await store.upsertWorkingMemory(parsed.data.content);
    return c.json({ saved: true, id: saved.id, workingMemory: saved.content, entry: saved });
  });

  app.get("/api/v1/memory/search", async (c) => {
    const q = c.req.query("q")?.trim() ?? "";
    const limitParam = Number(c.req.query("limit") ?? "10");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 30) : 10;
    if (!q) return c.json({ query: "", results: [], memories: [] });
    if (memoryEngine) {
      const results = await memoryEngine.recallSemantic(q, { topK: limit, threshold: 0.08 });
      return c.json({ query: q, results, memories: results });
    }
    const results = await store.semanticRecall(q, { limit, minSimilarity: 0.08 });
    return c.json({ query: q, results, memories: results });
  });

  app.get("/api/v1/memory/threads", async (c) => {
    if (!memoryEngine) {
      return c.json({ error: "@mastra/memory engine is not configured" }, 503);
    }
    const pageParam = Number(c.req.query("page") ?? "0");
    const perPageParam = Number(c.req.query("perPage") ?? "50");
    const page = Number.isFinite(pageParam) && pageParam >= 0 ? Math.trunc(pageParam) : 0;
    const perPage =
      Number.isFinite(perPageParam) && perPageParam > 0 ? Math.min(Math.trunc(perPageParam), 100) : 50;
    const result = await memoryEngine.listThreads({ page, perPage });
    return c.json(result);
  });

  app.post("/api/v1/memory/threads/:id/summarize", async (c) => {
    if (!memoryEngine) {
      return c.json({ error: "@mastra/memory engine is not configured" }, 503);
    }
    const threadId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      modelTier?: "local" | "cloud-fast" | "cloud-reasoning";
      instructions?: string;
      lastMessages?: number;
    };
    try {
      const result = await memoryEngine.summarizeThread(threadId, {
        modelTier: body.modelTier,
        instructions: body.instructions,
        lastMessages: body.lastMessages,
      });
      return c.json({
        threadId,
        summary: result.summary,
        extracted: result.extracted,
        usage: result.usage,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to summarize thread" },
        500,
      );
    }
  });

  app.delete("/api/v1/memory/threads/:id", async (c) => {
    if (!memoryEngine) {
      return c.json({ error: "@mastra/memory engine is not configured" }, 503);
    }
    const threadId = c.req.param("id");
    await memoryEngine.deleteThread(threadId);
    return c.json({ deleted: true, threadId });
  });

  // ---------------------------------------------------------------------------
  // Mastra vNext Workflows (Registry / Start / Stream / Watch / Suspend / Resume)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/workflows", (c) => {
    const includeSubWorkflows = c.req.query("includeSubWorkflows") === "true";
    return c.json({ workflows: workflowEngine.listWorkflows({ includeSubWorkflows }) });
  });

  app.get("/api/v1/workflows/runs", (c) => {
    return c.json({ runs: workflowEngine.listRuns() });
  });

  app.post("/api/v1/workflows/:id/run", async (c) => {
    const workflowId = c.req.param("id");
    const parsed = RunWorkflowRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    try {
      const outcome = await workflowEngine.startWorkflow(workflowId, parsed.data);
      return c.json(outcome);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to run workflow" },
        400,
      );
    }
  });

  app.post("/api/v1/workflows/:id/stream", async (c) => {
    const workflowId = c.req.param("id");
    const parsed = RunWorkflowRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    if (!workflowEngine.hasWorkflow(workflowId)) {
      return c.json({ error: `Workflow "${workflowId}" is not registered` }, 404);
    }

    let handle: Awaited<ReturnType<MatrixWorkflowEngine["startWorkflowStream"]>>;
    try {
      handle = await workflowEngine.startWorkflowStream(workflowId, parsed.data);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to start workflow stream" },
        400,
      );
    }

    return streamSSE(c, async (sse) => {
      try {
        for await (const event of handle.stream) {
          await sse.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
        }
        const outcome = await handle.result;
        await sse.writeSSE({
          event: "workflow-outcome",
          data: JSON.stringify(outcome),
        });
      } catch (err) {
        await sse.writeSSE({
          event: "workflow-error",
          data: JSON.stringify({
            runId: handle.runId,
            workflowId,
            type: "workflow-error",
            status: "failed",
            timestamp: new Date().toISOString(),
            payload: { message: err instanceof Error ? err.message : String(err) },
          }),
        });
      }
    });
  });

  app.post("/api/v1/workflows/:id/runs/:runId/resume", async (c) => {
    const workflowId = c.req.param("id");
    const runId = c.req.param("runId");
    const parsed = ResumeWorkflowRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    try {
      const outcome = await workflowEngine.resumeWorkflow(
        workflowId,
        runId,
        parsed.data.stepId,
        parsed.data.resumeData,
      );
      return c.json(outcome);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to resume workflow" },
        400,
      );
    }
  });

  app.post("/api/v1/workflows/:id/runs/:runId/resume-stream", async (c) => {
    const workflowId = c.req.param("id");
    const runId = c.req.param("runId");
    const parsed = ResumeWorkflowRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    let handle: Awaited<ReturnType<MatrixWorkflowEngine["resumeWorkflowStream"]>>;
    try {
      handle = await workflowEngine.resumeWorkflowStream(
        workflowId,
        runId,
        parsed.data.stepId,
        parsed.data.resumeData,
      );
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to resume workflow stream" },
        400,
      );
    }

    return streamSSE(c, async (sse) => {
      try {
        for await (const event of handle.stream) {
          await sse.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
        }
        const outcome = await handle.result;
        await sse.writeSSE({
          event: "workflow-outcome",
          data: JSON.stringify(outcome),
        });
      } catch (err) {
        await sse.writeSSE({
          event: "workflow-error",
          data: JSON.stringify({
            runId,
            workflowId,
            type: "workflow-error",
            status: "failed",
            timestamp: new Date().toISOString(),
            payload: { message: err instanceof Error ? err.message : String(err) },
          }),
        });
      }
    });
  });

  app.get("/api/v1/workflows/:id/runs/:runId/watch", (c) => {
    const workflowId = c.req.param("id");
    const runId = c.req.param("runId");
    const state = workflowEngine.getRunState(runId);
    if (!state || state.workflowId !== workflowId) {
      return c.json({ error: `Workflow run "${runId}" not found for "${workflowId}"` }, 404);
    }

    return streamSSE(c, async (sse) => {
      let closed = false;
      const queue: Array<ReturnType<typeof JSON.stringify> extends string ? { event: string; data: string; terminal: boolean } : never> = [];
      let wake: (() => void) | null = null;

      const push = (eventName: string, data: unknown, terminal: boolean) => {
        queue.push({ event: eventName, data: JSON.stringify(data), terminal });
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      };

      const unwatch = workflowEngine.watchWorkflowRun(
        runId,
        (evt) => {
          push(evt.type, evt, MatrixWorkflowEngine.isTerminalEvent(evt));
        },
        { replay: true },
      );

      sse.onAbort(() => {
        closed = true;
        unwatch();
        if (wake) {
          const fn = wake;
          wake = null;
          fn();
        }
      });

      try {
        while (!closed) {
          while (queue.length > 0 && !closed) {
            const item = queue.shift()!;
            await sse.writeSSE({ event: item.event, data: item.data });
            if (item.terminal) {
              // If replaying a run that suspended and later resumed, keep draining queued events
              const isSuspendedReplay =
                item.event === "workflow-step-suspended" &&
                (queue.length > 0 || workflowEngine.getRunState(runId)?.status !== "suspended");
              if (!isSuspendedReplay) {
                closed = true;
                break;
              }
            }
          }
          if (closed) break;
          const latest = workflowEngine.getRunState(runId);
          if (!latest || (latest.status !== "running" && queue.length === 0)) {
            break;
          }
          await new Promise<void>((resolveWait) => {
            wake = resolveWait;
          });
        }
      } finally {
        unwatch();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Mastra RAG Local Knowledge Base (@mastra/rag + pgvector HNSW)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/rag/documents", async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 100;
    const [stats, documents] = await Promise.all([
      ragEngine.getStats(),
      ragEngine.listDocuments(limit),
    ]);
    return c.json({ stats, documents });
  });

  app.post("/api/v1/rag/ingest", async (c) => {
    const parsed = RagIngestRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid ingest request", details: parsed.error.flatten() }, 400);
    }
    const body = parsed.data;

    try {
      if (body.path) {
        const result = await ragEngine.ingestPath({
          targetPath: body.path,
          recursive: body.recursive,
          maxFiles: body.maxFiles,
          chunkSize: body.chunkSize,
          overlap: body.overlap,
          extract: body.extract,
          force: body.force,
        });
        return c.json(result);
      }

      const title = body.title || "Untitled Note";
      const result = await ragEngine.ingestText({
        title,
        content: body.content!,
        source: body.source,
        docType: body.docType,
        chunkSize: body.chunkSize,
        overlap: body.overlap,
        metadata: body.metadata,
        extract: body.extract,
        force: body.force,
      });
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status =
        message.includes("outside allowed roots") || message.includes("sensitive file")
          ? 403
          : 500;
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/v1/rag/query", async (c) => {
    const parsed = RagQueryRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    try {
      const mode = parsed.data.mode ?? "hybrid";
      const rerankEnabled = Boolean(parsed.data.rerank);
      const results = await ragEngine.query({
        query: parsed.data.query,
        topK: parsed.data.topK,
        minSimilarity: parsed.data.minSimilarity,
        sourcePrefix: parsed.data.sourcePrefix,
        mode,
        rerank: rerankEnabled,
        rerankWeights: parsed.data.rerankWeights,
        randomWalkSteps: parsed.data.randomWalkSteps,
        restartProb: parsed.data.restartProb,
        graphThreshold: parsed.data.graphThreshold,
        modelTier: parsed.data.modelTier,
      });
      return c.json({
        query: parsed.data.query,
        mode,
        reranked: rerankEnabled,
        count: results.length,
        results,
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.get("/api/v1/rag/graph", (c) => {
    return c.json(ragEngine.getGraphStats());
  });

  app.post("/api/v1/rag/graph/rebuild", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      threshold?: number;
      maxNodes?: number;
      sourcePrefix?: string;
    };
    const threshold =
      typeof body.threshold === "number" && body.threshold >= 0 && body.threshold <= 1
        ? body.threshold
        : undefined;
    const maxNodes =
      typeof body.maxNodes === "number" && Number.isInteger(body.maxNodes) && body.maxNodes >= 1
        ? Math.min(body.maxNodes, 5000)
        : undefined;
    const sourcePrefix =
      typeof body.sourcePrefix === "string" && body.sourcePrefix.trim()
        ? body.sourcePrefix.trim()
        : undefined;

    try {
      const stats = await ragEngine.buildGraph({ threshold, maxNodes, sourcePrefix });
      return c.json(stats);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.delete("/api/v1/rag/documents/:id", async (c) => {
    const idOrSource = decodeURIComponent(c.req.param("id"));
    const deleted = await ragEngine.deleteDocument(idOrSource);
    if (!deleted) {
      return c.json({ error: "Document not found" }, 404);
    }
    return c.json({ deleted: true, id: idOrSource });
  });

  app.post("/api/v1/rag/reindex", async (c) => {
    try {
      const result = await store.reindexAllEmbeddings();
      ragEngine.invalidateGraph();
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The store refuses to reindex while the embedding endpoint is down;
      // surface that as 503 instead of a generic 500.
      const status = message.includes("Refusing to reindex") ? 503 : 500;
      return c.json({ error: message }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Mastra Agent Network (Multi-Agent Collaboration)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/network/agents", (c) => {
    return c.json({
      networkName: "matrix-collaborative-network",
      agents: networkEngine.listSpecialists(),
    });
  });

  app.post("/api/v1/network/run", async (c) => {
    const parsed = NetworkRunRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    try {
      const result = await networkEngine.runTask({
        task: parsed.data.task,
        modelTier: parsed.data.modelTier,
      });
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/v1/network/stream", async (c) => {
    const parsed = NetworkRunRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const abortController = new AbortController();
    const onReqAbort = () => abortController.abort();
    c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });

    let handle: Awaited<ReturnType<MatrixAgentNetworkEngine["streamTask"]>>;
    try {
      handle = await networkEngine.streamTask({
        task: parsed.data.task,
        modelTier: parsed.data.modelTier,
        signal: abortController.signal,
      });
    } catch (err) {
      c.req.raw.signal.removeEventListener("abort", onReqAbort);
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }

    return streamSSE(c, async (sse) => {
      sse.onAbort(() => {
        abortController.abort();
      });
      try {
        for await (const event of handle.stream) {
          if (abortController.signal.aborted) break;
          await sse.writeSSE({
            event: event.type,
            data: JSON.stringify(event),
          });
        }
      } catch (err) {
        if (!abortController.signal.aborted) {
          await sse.writeSSE({
            event: "network-error",
            data: JSON.stringify({
              type: "network-error",
              traceId: "",
              networkName: handle.networkName,
              modelId: handle.modelId,
              error: err instanceof Error ? err.message : String(err),
              timestamp: new Date().toISOString(),
            }),
          });
        }
      } finally {
        c.req.raw.signal.removeEventListener("abort", onReqAbort);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Mastra Evals (@mastra/evals LLM-Judge Metrics & Batch Dataset Pipeline)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/evals", async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30;
    return c.json(await evalsEngine.getSummary(limit));
  });

  app.get("/api/v1/evals/metrics", (c) => {
    return c.json({ metrics: evalsEngine.listMetrics() });
  });

  app.post("/api/v1/evals/run", async (c) => {
    const parsed = EvalsRunRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const record = await evalsEngine.evaluateTurn({
      source: "manual",
      input: parsed.data.input,
      output: parsed.data.output,
      context: parsed.data.context,
      sourceText: parsed.data.sourceText,
      referenceTone: parsed.data.referenceTone,
      modelId: parsed.data.modelId,
      metrics: parsed.data.metrics,
    });
    return c.json({ evaluation: record });
  });

  app.post("/api/v1/evals/batch", async (c) => {
    const parsed = EvalsBatchRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid batch eval request", details: parsed.error.flatten() }, 400);
    }

    try {
      const result = await evalsEngine.evaluateDataset({
        datasetName: parsed.data.datasetName,
        items: parsed.data.items,
        metrics: parsed.data.metrics,
        concurrency: parsed.data.concurrency,
        thresholds: parsed.data.thresholds,
        persist: parsed.data.persist,
      });
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Mastra OpenTelemetry Traces & Summary
  // ---------------------------------------------------------------------------
  app.get("/api/v1/telemetry/traces", async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 50;
    const [summary, spans] = await Promise.all([
      telemetry.getSummary(),
      telemetry.listSpans(limit),
    ]);
    return c.json({ summary, spans });
  });

  // ---------------------------------------------------------------------------
  // Mastra Voice (@mastra/core/voice — STT / TTS / Realtime Status)
  // ---------------------------------------------------------------------------
  if (voiceEngine) {
    app.get("/api/v1/voice/status", async (c) => {
      return c.json(await voiceEngine.getStatus());
    });

    app.get("/api/v1/voice/speakers", async (c) => {
      const speakers = await voiceEngine.getSpeakers();
      return c.json({
        defaultSpeaker: voiceEngine.getDefaultSpeaker(),
        speakers,
      });
    });

    app.post("/api/v1/voice/stt", async (c) => {
      const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB
      const contentType = c.req.header("content-type") ?? "";

      try {
        let audioBuffer: Buffer;
        let filename = "audio.webm";
        let mimeType = "audio/webm";
        let language: string | undefined;
        let prompt: string | undefined;

        if (contentType.includes("multipart/form-data")) {
          const form = await c.req.formData();
          const fileEntry = form.get("audio") ?? form.get("file");
          if (!(fileEntry instanceof Blob)) {
            return c.json({ error: "Missing multipart audio file field (`audio` or `file`)." }, 400);
          }
          if (fileEntry.size === 0) {
            return c.json({ error: "Audio file is empty." }, 400);
          }
          if (fileEntry.size > MAX_AUDIO_BYTES) {
            return c.json({ error: "Audio file exceeds 25 MB limit." }, 413);
          }
          audioBuffer = Buffer.from(await fileEntry.arrayBuffer());
          if ("name" in fileEntry && typeof fileEntry.name === "string" && fileEntry.name) {
            filename = fileEntry.name;
          }
          if (fileEntry.type) mimeType = fileEntry.type;
          const langField = form.get("language");
          if (typeof langField === "string" && langField.trim()) language = langField.trim();
          const promptField = form.get("prompt");
          if (typeof promptField === "string" && promptField.trim()) prompt = promptField.trim();
        } else {
          const body = (await c.req.json().catch(() => ({}))) as {
            audioBase64?: string;
            filename?: string;
            mimeType?: string;
            language?: string;
            prompt?: string;
          };
          if (!body.audioBase64 || typeof body.audioBase64 !== "string") {
            return c.json(
              { error: "Provide multipart/form-data (`audio`) or JSON (`audioBase64`)." },
              400,
            );
          }
          const rawBase64 = body.audioBase64.replace(/^data:[^;]+;base64,/, "");
          audioBuffer = Buffer.from(rawBase64, "base64");
          if (audioBuffer.length === 0) {
            return c.json({ error: "Decoded audio payload is empty." }, 400);
          }
          if (audioBuffer.length > MAX_AUDIO_BYTES) {
            return c.json({ error: "Audio payload exceeds 25 MB limit." }, 413);
          }
          if (body.filename) filename = body.filename;
          if (body.mimeType) mimeType = body.mimeType;
          if (body.language?.trim()) language = body.language.trim();
          if (body.prompt?.trim()) prompt = body.prompt.trim();
        }

        const extMatch = filename.match(/\.([a-zA-Z0-9]+)$/);
        const filetype = extMatch ? extMatch[1] : undefined;

        const result = await voiceEngine.transcribe(audioBuffer, {
          filename,
          filetype,
          mimeType,
          language,
          prompt,
        });
        return c.json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes("not configured") ? 503 : 500;
        return c.json({ error: message }, status);
      }
    });

    app.post("/api/v1/voice/tts", async (c) => {
      const parsed = VoiceTtsRequestSchema.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) {
        return c.json({ error: "Invalid TTS request", details: parsed.error.flatten() }, 400);
      }

      try {
        const result = await voiceEngine.synthesize(parsed.data.text, {
          speaker: parsed.data.speaker,
          format: parsed.data.format,
          speed: parsed.data.speed,
        });
        const audioBytes = await streamToBuffer(result.stream);
        return new Response(new Uint8Array(audioBytes), {
          status: 200,
          headers: {
            "Content-Type": result.contentType,
            "Content-Length": String(audioBytes.length),
            "Cache-Control": "no-store",
            "X-Voice-Provider": result.provider,
            "X-Voice-Speaker": encodeURIComponent(result.speaker),
            "X-Voice-Model": result.model,
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes("not configured") ? 503 : 500;
        return c.json({ error: message }, status);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Mastra Guardrails (@mastra/core/processors Input & Output Processors)
  // ---------------------------------------------------------------------------
  if (guardrailsEngine) {
    app.get("/api/v1/guardrails/status", (c) => {
      return c.json(guardrailsEngine.getStatus());
    });

    app.post("/api/v1/guardrails/check", async (c) => {
      const parsed = GuardrailCheckRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: "Invalid guardrail check request", details: parsed.error.flatten() }, 400);
      }
      try {
        const result = await guardrailsEngine.checkText(parsed.data);
        return c.json(result);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });
  }

  // ---------------------------------------------------------------------------
  // New Mastra Scorers (`Mastra.addScorer`, `createScorer()`, prebuilt scorers)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/scorers", (c) => {
    const scorers = evalsEngine.listScorers();
    return c.json({ scorers });
  });

  app.post("/api/v1/scorers/:id/run", async (c) => {
    const scorerId = c.req.param("id");
    const parsed = RunScorerRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid scorer request", details: parsed.error.flatten() }, 400);
    }

    try {
      const result = await evalsEngine.runScorerById(scorerId, parsed.data);
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("not found")
        ? 404
        : message.includes("requires an LLM judge")
          ? 503
          : 500;
      return c.json({ error: message }, status);
    }
  });

  // ---------------------------------------------------------------------------
  // Mastra VNext Streaming (`fullStream`, `smoothStream`, AI SDK v5 / UI Message, Replay)
  // ---------------------------------------------------------------------------
  if (mastraEngine) {
    app.post("/api/v1/agent/vnext-stream", async (c) => {
      const parsed = AgentVNextStreamRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: "Invalid VNext stream request", details: parsed.error.flatten() }, 400);
      }

      const body = parsed.data;
      const session = body.sessionId ? await store.getSession(body.sessionId) : null;
      if (body.sessionId && !session) {
        return c.json({ error: `Session "${body.sessionId}" not found` }, 404);
      }

      const abortController = new AbortController();
      const onReqAbort = () => abortController.abort();
      c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });

      let handle: Awaited<ReturnType<MastraChatEngine["streamVNext"]>>;
      try {
        handle = await mastraEngine.streamVNext({
          prompt: body.prompt,
          instructions: body.instructions,
          modelTier: body.modelTier,
          localModelId: body.localModelId,
          session: session ?? undefined,
          enableTools: body.enableTools,
          maxSteps: body.maxSteps,
          format: body.format,
          smooth: body.smooth,
          cacheForReplay: body.cacheForReplay,
          disableGuardrails: body.disableGuardrails,
          output: body.outputSchema,
          structuredInstructions: body.structuredInstructions,
          jsonPromptInjection: body.jsonPromptInjection,
          errorStrategy: body.errorStrategy,
          fallbackValue: body.fallbackValue,
          signal: abortController.signal,
        });
      } catch (err) {
        c.req.raw.signal.removeEventListener("abort", onReqAbort);
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }

      return streamSSE(c, async (sse) => {
        sse.onAbort(() => {
          abortController.abort();
        });
        try {
          await sse.writeSSE({
            event: "stream-start",
            data: JSON.stringify({
              runId: handle.runId,
              format: handle.format,
              cached: handle.cached,
              modelId: handle.modelId,
              provider: handle.provider,
            }),
          });

          for await (const chunk of handle.stream) {
            if (abortController.signal.aborted) break;
            const eventName =
              typeof chunk === "object" && chunk !== null && "type" in chunk
                ? String((chunk as { type: unknown }).type)
                : "chunk";
            await sse.writeSSE({
              event: eventName,
              data: JSON.stringify(chunk),
            });
          }

          if (!abortController.signal.aborted) {
            const [text, usage, finishReason] = await Promise.all([
              handle.text,
              handle.usage,
              handle.finishReason,
            ]);
            const tripwire = handle.tripwire();
            await sse.writeSSE({
              event: "stream-complete",
              data: JSON.stringify({
                runId: handle.runId,
                format: handle.format,
                cached: handle.cached,
                text,
                usage,
                finishReason,
                ...(tripwire ? { tripwire } : {}),
                modelId: handle.modelId,
                provider: handle.provider,
              }),
            });
          }
        } catch (err) {
          if (!abortController.signal.aborted) {
            await sse.writeSSE({
              event: "error",
              data: JSON.stringify({
                message: err instanceof Error ? err.message : String(err),
              }),
            });
          }
        } finally {
          c.req.raw.signal.removeEventListener("abort", onReqAbort);
        }
      });
    });

    app.get("/api/v1/agent/streams/:runId/replay", async (c) => {
      const runId = c.req.param("runId");
      const offsetParam = Number(c.req.query("offset") ?? "0");
      const offset = Number.isFinite(offsetParam) && offsetParam >= 0 ? Math.trunc(offsetParam) : 0;
      const formatParam = c.req.query("format");
      const formatOverride: VNextStreamFormat | undefined =
        formatParam === "mastra" || formatParam === "aisdk-v5" || formatParam === "ui-message"
          ? formatParam
          : undefined;

      const replay = await mastraEngine.getStreamReplayRegistry().createReplay(runId, offset);
      if (!replay) {
        return c.json({ error: `Cached stream "${runId}" not found` }, 404);
      }

      const format = formatOverride ?? replay.meta.format;

      return streamSSE(c, async (sse) => {
        await sse.writeSSE({
          event: "replay-start",
          data: JSON.stringify({
            runId,
            format,
            offset,
            createdAt: replay.meta.createdAt,
            modelId: replay.meta.modelId,
            provider: replay.meta.provider,
          }),
        });

        const reader = replay.stream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const adapted = adaptVNextChunk(value, format);
            if (adapted === undefined) continue;
            const eventName =
              typeof adapted === "object" && adapted !== null && "type" in adapted
                ? String((adapted as { type: unknown }).type)
                : "chunk";
            await sse.writeSSE({
              event: eventName,
              data: JSON.stringify(adapted),
            });
          }
        } finally {
          reader.releaseLock();
        }

        await sse.writeSSE({
          event: "replay-complete",
          data: JSON.stringify({ runId, format }),
        });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Mastra Observability Subsystem (@mastra/core/observability & scoreTraces)
  // ---------------------------------------------------------------------------
  if (observability) {
    app.get("/api/v1/observability/status", (c) => {
      return c.json(observability.getStatus());
    });

    app.get("/api/v1/observability/traces", async (c) => {
      const pageParam = Number(c.req.query("page") ?? "0");
      const perPageParam = Number(c.req.query("perPage") ?? "20");
      const page = Number.isFinite(pageParam) && pageParam >= 0 ? Math.trunc(pageParam) : 0;
      const perPage =
        Number.isFinite(perPageParam) && perPageParam > 0
          ? Math.min(Math.trunc(perPageParam), 100)
          : 20;
      const entityName = c.req.query("entityName")?.trim() || undefined;
      const entityId = c.req.query("entityId")?.trim() || undefined;
      const statusParam = c.req.query("status")?.trim();
      const status =
        statusParam === "running" || statusParam === "success" || statusParam === "error"
          ? statusParam
          : undefined;
      const tagsParam = c.req.query("tags")?.trim();
      const tags = tagsParam
        ? tagsParam
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean)
        : undefined;

      try {
        const result = await observability.listTraces({
          page,
          perPage,
          entityName,
          entityId,
          status,
          tags,
        });
        return c.json(result);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/v1/observability/traces/score", async (c) => {
      const parsed = ScoreTracesRequestSchema.safeParse(await c.req.json().catch(() => ({})));
      if (!parsed.success) {
        return c.json(
          { error: "Invalid scoreTraces request", details: parsed.error.flatten() },
          400,
        );
      }

      try {
        const result = await observability.scoreTraces(parsed.data);
        return c.json(result);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const status = message.includes("not found") ? 404 : 500;
        return c.json({ error: message }, status);
      }
    });

    app.get("/api/v1/observability/traces/:traceId", async (c) => {
      const traceId = c.req.param("traceId");
      try {
        const trace = await observability.getTraceDetails(traceId);
        if (!trace) {
          return c.json({ error: `Trace "${traceId}" not found` }, 404);
        }
        return c.json(trace);
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.get("/api/v1/observability/traces/:traceId/scores", async (c) => {
      const traceId = c.req.param("traceId");
      const spanId = c.req.query("spanId")?.trim() || undefined;
      try {
        const scores = await observability.listScoresByTrace(traceId, spanId);
        return c.json({ traceId, spanId, count: scores.length, scores });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });

    app.post("/api/v1/observability/flush", async (c) => {
      await observability.flush();
      return c.json({ flushed: true, status: observability.getStatus() });
    });
  }
}
