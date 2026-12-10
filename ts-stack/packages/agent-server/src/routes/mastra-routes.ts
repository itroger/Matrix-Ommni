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
} from "@matrix-agent/shared-types";
import type { MastraChatEngine } from "../engines/mastra-engine.ts";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixGuardrailsEngine } from "../guardrails/mastra-guardrails.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import { adaptVNextChunk, type VNextStreamFormat } from "../streaming/vnext-stream.ts";
import type { MatrixVoiceEngine } from "../voice/mastra-voice.ts";
import type { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";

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

export interface MastraRoutesDeps {
  store: PgVectorStore;
  memoryEngine?: MatrixMemoryEngine;
  mastraEngine?: MastraChatEngine;
  guardrailsEngine?: MatrixGuardrailsEngine;
  workflowEngine: MatrixWorkflowEngine;
  ragEngine: MatrixRagEngine;
  networkEngine: MatrixAgentNetworkEngine;
  evalsEngine: MatrixEvalsEngine;
  voiceEngine?: MatrixVoiceEngine;
}

/**
 * Registers Matrix-specific REST routes under the `@mastra/hono` API prefix
 * (default `/api/mastra/matrix/*`).
 *
 * Capabilities that overlap the native `@mastra/hono` `MastraServer` surface
 * (agents generate/stream, memory working-memory/search/threads, workflow
 * run/stream/resume/watch, voice speakers/stt/tts, scorer listing) are served
 * natively at `{MASTRA_API_PREFIX}/agents|memory|workflows|scores` and are
 * intentionally NOT re-registered here. What remains are the Matrix-only
 * semantics:
 * - VNext streaming with replay cache (`{basePath}/agent/*`)
 * - Memory engine status & thread summarize (`{basePath}/memory/*`)
 * - Global in-memory workflow run registry (`{basePath}/workflows/runs`)
 * - RAG Knowledge Base (`{basePath}/rag/*`)
 * - Agent Network (`{basePath}/network/*`)
 * - Evals pipeline (`{basePath}/evals/*`)
 * - Voice engine status (`{basePath}/voice/status`)
 * - Guardrails (`{basePath}/guardrails/*`)
 * - Manual scorer runs (`{basePath}/scorers/:id/run`)
 *
 * Traces, logs, scores, and flush are served natively by the mounted
 * `@mastra/hono` `MastraServer` adapter (`{MASTRA_API_PREFIX}/observability/*`)
 * backed by the Mastra v1 native `Observability` subsystem.
 */
export function registerMastraRoutes(
  app: Hono,
  basePath: string,
  deps: MastraRoutesDeps,
): void {
  const {
    store,
    memoryEngine,
    mastraEngine,
    guardrailsEngine,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    voiceEngine,
  } = deps;

  // ---------------------------------------------------------------------------
  // Mastra Memory (@mastra/memory — engine status, thread summarization)
  //
  // Working Memory reads/writes, semantic recall, thread listing, and thread
  // deletion are served natively at `{MASTRA_API_PREFIX}/memory/*`.
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/memory/status`, (c) => {
    if (!memoryEngine) {
      return c.json({ error: "@mastra/memory engine is not configured" }, 503);
    }
    return c.json(memoryEngine.getStatus());
  });

  app.post(`${basePath}/memory/threads/:id/summarize`, async (c) => {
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

  // ---------------------------------------------------------------------------
  // Mastra vNext Workflows — global in-memory run registry.
  //
  // Workflow listing, start/stream/resume/watch are served natively at
  // `{MASTRA_API_PREFIX}/workflows/*`.
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/workflows/runs`, async (c) => {
    const workflowId = c.req.query("workflowId") || undefined;
    return c.json({ runs: await workflowEngine.listPersistedRuns(workflowId) });
  });

  // ---------------------------------------------------------------------------
  // Mastra RAG Local Knowledge Base (@mastra/rag + pgvector HNSW)
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/rag/documents`, async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 100;
    const [stats, documents] = await Promise.all([
      ragEngine.getStats(),
      ragEngine.listDocuments(limit),
    ]);
    return c.json({ stats, documents });
  });

  app.post(`${basePath}/rag/ingest`, async (c) => {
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

  app.post(`${basePath}/rag/query`, async (c) => {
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

  app.get(`${basePath}/rag/graph`, (c) => {
    return c.json(ragEngine.getGraphStats());
  });

  app.post(`${basePath}/rag/graph/rebuild`, async (c) => {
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

  app.delete(`${basePath}/rag/documents/:id`, async (c) => {
    const idOrSource = decodeURIComponent(c.req.param("id"));
    const deleted = await ragEngine.deleteDocument(idOrSource);
    if (!deleted) {
      return c.json({ error: "Document not found" }, 404);
    }
    return c.json({ deleted: true, id: idOrSource });
  });

  app.post(`${basePath}/rag/reindex`, async (c) => {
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
  app.get(`${basePath}/network/agents`, (c) => {
    return c.json({
      networkName: "matrix-collaborative-network",
      agents: networkEngine.listSpecialists(),
    });
  });

  app.post(`${basePath}/network/run`, async (c) => {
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

  app.post(`${basePath}/network/stream`, async (c) => {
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

  // Native Mastra v1 `supervisor.network()` routing loop over SSE
  app.post(`${basePath}/network/native`, async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      task?: string;
      modelTier?: "local" | "cloud-fast" | "cloud-reasoning";
      maxSteps?: number;
      threadId?: string;
      resourceId?: string;
    };
    const parsed = NetworkRunRequestSchema.safeParse({
      task: body.task,
      modelTier: body.modelTier,
    });
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    try {
      const networkStream = await networkEngine.runNativeNetwork({
        task: parsed.data.task,
        modelTier: parsed.data.modelTier,
        maxSteps: body.maxSteps,
        threadId: body.threadId,
        resourceId: body.resourceId,
      });
      return streamSSE(c, async (sse) => {
        for await (const chunk of networkStream) {
          await sse.writeSSE({
            event: String((chunk as { type?: string }).type ?? "network-chunk"),
            data: JSON.stringify(chunk),
          });
        }
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // ---------------------------------------------------------------------------
  // Mastra Evals (@mastra/evals LLM-Judge Metrics & Batch Dataset Pipeline)
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/evals`, async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30;
    return c.json(await evalsEngine.getSummary(limit));
  });

  app.get(`${basePath}/evals/metrics`, (c) => {
    return c.json({ metrics: evalsEngine.listMetrics() });
  });

  app.post(`${basePath}/evals/run`, async (c) => {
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

  app.post(`${basePath}/evals/batch`, async (c) => {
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
  // Mastra Voice (@mastra/core/voice — engine status; realtime WS lives at
  // `{MASTRA_API_PREFIX}/matrix/voice/realtime`)
  //
  // Speaker listing, STT (`/agents/:agentId/voice/listen`), and TTS
  // (`/agents/:agentId/voice/speak`) are served natively for the `matrixChat`
  // agent at `{MASTRA_API_PREFIX}/agents/matrixChat/voice/*`.
  // ---------------------------------------------------------------------------
  if (voiceEngine) {
    app.get(`${basePath}/voice/status`, async (c) => {
      return c.json(await voiceEngine.getStatus());
    });
  }

  // ---------------------------------------------------------------------------
  // Mastra Guardrails (@mastra/core/processors Input & Output Processors)
  // ---------------------------------------------------------------------------
  if (guardrailsEngine) {
    app.get(`${basePath}/guardrails/status`, (c) => {
      return c.json(guardrailsEngine.getStatus());
    });

    app.post(`${basePath}/guardrails/check`, async (c) => {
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
  //
  // Scorer listing is served natively at `{MASTRA_API_PREFIX}/scores/scorers`.
  // ---------------------------------------------------------------------------
  app.post(`${basePath}/scorers/:id/run`, async (c) => {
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
  //
  // Native `POST /agents/matrixChat/stream/vnext` covers the plain case; this
  // route adds Matrix-only semantics: `format` adaptation, `smooth`,
  // `cacheForReplay`, `disableGuardrails`, tripwire reporting, and named
  // `stream-start` / `stream-complete` SSE events.
  // ---------------------------------------------------------------------------
  if (mastraEngine) {
    app.post(`${basePath}/agent/vnext-stream`, async (c) => {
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

    app.get(`${basePath}/agent/streams/:runId/replay`, async (c) => {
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
}
