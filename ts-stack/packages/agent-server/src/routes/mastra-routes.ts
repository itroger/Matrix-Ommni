import type { Hono } from "hono";
import type { PgVectorStore } from "@matrix-agent/core-infra";
import {
  EvalsRunRequestSchema,
  NetworkRunRequestSchema,
  RagIngestRequestSchema,
  RagQueryRequestSchema,
  ResumeWorkflowRequestSchema,
  RunWorkflowRequestSchema,
  UpsertWorkingMemoryRequestSchema,
} from "@matrix-agent/shared-types";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import type { MatrixRagEngine } from "../rag/mastra-rag.ts";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";
import type { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";

export interface MastraRoutesDeps {
  store: PgVectorStore;
  workflowEngine: MatrixWorkflowEngine;
  ragEngine: MatrixRagEngine;
  networkEngine: MatrixAgentNetworkEngine;
  evalsEngine: MatrixEvalsEngine;
  telemetry: MatrixTelemetry;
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
  const { store, workflowEngine, ragEngine, networkEngine, evalsEngine, telemetry } = deps;

  // ---------------------------------------------------------------------------
  // Mastra Working Memory & pgvector Semantic Recall
  // ---------------------------------------------------------------------------
  app.get("/api/v1/memory/working", async (c) => {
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
    const saved = await store.upsertWorkingMemory(parsed.data.content);
    return c.json({ saved: true, id: saved.id, workingMemory: saved.content, entry: saved });
  });

  app.get("/api/v1/memory/search", async (c) => {
    const q = c.req.query("q")?.trim() ?? "";
    const limitParam = Number(c.req.query("limit") ?? "10");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 30) : 10;
    if (!q) return c.json({ query: "", results: [], memories: [] });
    const results = await store.semanticRecall(q, { limit, minSimilarity: 0.08 });
    return c.json({ query: q, results, memories: results });
  });

  // ---------------------------------------------------------------------------
  // Mastra vNext Workflows (Start / Suspend / Resume)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/workflows", (c) => {
    return c.json({ workflows: workflowEngine.listWorkflows() });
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
      const results = await ragEngine.query({
        query: parsed.data.query,
        topK: parsed.data.topK,
        minSimilarity: parsed.data.minSimilarity,
        sourcePrefix: parsed.data.sourcePrefix,
      });
      return c.json({ query: parsed.data.query, count: results.length, results });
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

  // ---------------------------------------------------------------------------
  // Mastra Evals (Quality & Faithfulness Metrics)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/evals", async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30;
    return c.json(await evalsEngine.getSummary(limit));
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
      modelId: parsed.data.modelId,
    });
    return c.json({ evaluation: record });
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
}
