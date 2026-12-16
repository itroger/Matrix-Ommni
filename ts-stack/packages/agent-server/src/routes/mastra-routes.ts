import type { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { CoreConfig, MatrixPostgresStore } from "@matrix-agent/core-infra";
import {
  NetworkRunRequestSchema,
  RagIngestRequestSchema,
  RagQueryRequestSchema,
} from "@matrix-agent/shared-types";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import type { MatrixVoiceEngine } from "../voice/mastra-voice.ts";

export interface MastraRoutesDeps {
  store: MatrixPostgresStore;
  config?: Pick<CoreConfig, "OBSERVABILITY_ENABLED" | "OBSERVABILITY_OTLP_ENDPOINT" | "OBSERVABILITY_SERVICE_NAME">;
  ragEngine: MatrixRagEngine;
  networkEngine: MatrixAgentNetworkEngine;
  evalsEngine: MatrixEvalsEngine;
  voiceEngine?: MatrixVoiceEngine;
}

/**
 * Registers Matrix-specific REST routes under the `@mastra/hono` API prefix
 * (default `/api/mastra/matrix/*`).
 *
 * Capabilities covered by the native `@mastra/hono` `MastraServer` surface
 * (agents, memory, workflows, scores, datasets, schedules, voice speakers/stt/tts,
 * logs, observability traces) are served natively at `{MASTRA_API_PREFIX}/*`.
 * Only Matrix-specific business endpoints consumed by clients remain here:
 * - Observability config summary (`{basePath}/observability/summary`)
 * - Local RAG Knowledge Base (`{basePath}/rag/*`)
 * - Agent Network Matrix orchestration (`{basePath}/network/agents|run|stream`)
 * - Evals summary (`{basePath}/evals`)
 * - Voice engine status (`{basePath}/voice/status`)
 */
export function registerMastraRoutes(
  app: Hono,
  basePath: string,
  deps: MastraRoutesDeps,
): void {
  const {
    ragEngine,
    networkEngine,
    evalsEngine,
    voiceEngine,
  } = deps;

  app.get(`${basePath}/observability/summary`, (c) => {
    const config = deps.config;
    return c.json({
      serviceName: config?.OBSERVABILITY_SERVICE_NAME ?? "matrix-agent",
      otelEnabled: config?.OBSERVABILITY_ENABLED ?? false,
      otlpEndpoint: config?.OBSERVABILITY_OTLP_ENDPOINT ?? null,
    });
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
      const result = await ragEngine.reindexAllEmbeddings();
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

  // Native `POST {MASTRA_API_PREFIX}/agents/networkSupervisor/network` serves
  // the raw Mastra `supervisor.network()` routing loop.

  // ---------------------------------------------------------------------------
  // Mastra Evals (@mastra/evals summary)
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/evals`, async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30;
    return c.json(await evalsEngine.getSummary(limit));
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
}
