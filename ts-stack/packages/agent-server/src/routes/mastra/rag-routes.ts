import { RagIngestRequestSchema, RagQueryRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import type { MatrixRagEngine } from "../../mastra/rag/mastra-rag.ts";

export interface RagRoutesDeps {
  ragEngine: MatrixRagEngine;
}

/** Local RAG Knowledge Base endpoints backed by `@mastra/rag` + pgvector. */
export function registerRagRoutes(app: Hono, basePath: string, deps: RagRoutesDeps): void {
  const { ragEngine } = deps;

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
        message.includes("outside allowed roots") || message.includes("sensitive file") ? 403 : 500;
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
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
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
}
