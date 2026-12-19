import { describe, expect, test } from "bun:test";
import type { MastraLanguageModel } from "@mastra/core/agent";
import type { RelevanceScoreProvider } from "@mastra/core/relevance";
import type { MastraEmbeddingModel } from "@mastra/core/vector";
import type {
  MatrixPostgresStore,
  RagChunkWithEmbedding,
  RagDocument,
  RagStats,
} from "@matrix-agent/core-infra";
import { RagIngestRequestSchema, RagQueryRequestSchema } from "@matrix-agent/shared-types";
import { Hono } from "hono";
import { MatrixRagEngine } from "../src/mastra/rag/mastra-rag.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import { InMemoryRagVectorStore } from "./helpers/in-memory-rag-vector-store.ts";

/**
 * Deterministic 8-dim mock embedding model so GraphRAG, MatrixRagVectorStore,
 * and createVectorQueryTool/createGraphRAGTool run completely offline.
 */
function makeMockEmbedder(
  vectorsByNeedle: Array<[string, number[]]>,
): MastraEmbeddingModel<string> {
  const defaultVec = [1, 0, 0, 0, 0, 0, 0, 0];
  const pick = (text: string): number[] => {
    const lower = text.toLowerCase();
    for (const [needle, vec] of vectorsByNeedle) {
      if (lower.includes(needle.toLowerCase())) return vec;
    }
    return defaultVec;
  };
  return {
    specificationVersion: "v2",
    provider: "mock-embedder",
    modelId: "mock-embed-8d",
    maxEmbeddingsPerCall: 32,
    supportsParallelCalls: true,
    async doEmbed({ values }) {
      return {
        embeddings: values.map(pick),
        usage: { tokens: values.length * 4 },
      };
    },
  };
}

/**
 * Deterministic mock AI SDK V2 LanguageModel for `@mastra/rag` extractors
 * (TitleExtractor, SummaryExtractor, KeywordExtractor, QuestionsAnsweredExtractor)
 * and `rerank()` (`MastraAgentRelevanceScorer`).
 */
function makeMockLanguageModel(handler: (promptText: string) => string): MastraLanguageModel {
  const model = {
    specificationVersion: "v2" as const,
    provider: "mock-llm",
    modelId: "mock-llm-v2",
    supportedUrls: {},
    async doGenerate(options: { prompt?: Array<{ role: string; content: unknown }> }) {
      const promptText = JSON.stringify(options?.prompt ?? "");
      const text = handler(promptText);
      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error("doStream not used in unit tests");
    },
  };
  return model as unknown as MastraLanguageModel;
}

/**
 * Lightweight in-memory fake of `MatrixPostgresStore`'s RAG methods.
 */
function createFakeRagStore() {
  const docs = new Map<string, RagDocument>();
  const chunksByDoc = new Map<string, RagChunkWithEmbedding[]>();
  let seq = 1;

  const store = {
    async ensureRagSchema() {},
    async getRagDocumentBySource(source: string): Promise<RagDocument | null> {
      return docs.get(source) ?? null;
    },
    async upsertRagDocument(input: {
      source: string;
      title: string;
      docType: string;
      contentHash: string;
      chunkCount: number;
      metadata?: Record<string, unknown>;
    }): Promise<RagDocument> {
      const now = new Date().toISOString();
      const existing = docs.get(input.source);
      const id = existing?.id ?? `doc-${seq++}`;
      const doc: RagDocument = {
        id,
        source: input.source,
        title: input.title,
        docType: input.docType,
        contentHash: input.contentHash,
        chunkCount: input.chunkCount,
        metadata: input.metadata ?? {},
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      docs.set(input.source, doc);
      return doc;
    },
    async listRagDocuments(limit = 100): Promise<RagDocument[]> {
      return Array.from(docs.values()).slice(0, limit);
    },
    async deleteRagDocument(idOrSource: string): Promise<boolean> {
      for (const [source, doc] of docs.entries()) {
        if (doc.id === idOrSource || source === idOrSource) {
          docs.delete(source);
          chunksByDoc.delete(doc.id);
          return true;
        }
      }
      return false;
    },
    async getRagStats(): Promise<RagStats> {
      return {
        documentCount: docs.size,
        chunkCount: Array.from(docs.values()).reduce((sum, doc) => sum + doc.chunkCount, 0),
      };
    },
  };

  return {
    store: store as unknown as MatrixPostgresStore,
    getStoredChunks: () => Array.from(chunksByDoc.values()).flat(),
  };
}

describe("MatrixRagEngine — @mastra/rag full capabilities", () => {
  test("MDocument.chunk({ extract }) runs LLM metadata extraction (title, summary, keywords, Q&A)", async () => {
    const embedder = makeMockEmbedder([["mastra", [1, 0, 0, 0, 0, 0, 0, 0]]]);
    const { store } = createFakeRagStore();

    const extractModel = makeMockLanguageModel((prompt) => {
      const lower = prompt.toLowerCase();
      if (
        lower.includes("questions this context") ||
        (lower.includes("generate") && lower.includes("question"))
      ) {
        return "1. How does Matrix index 2304-dim embeddings?\n2. What retrieval modes are supported?";
      }
      if (lower.includes("keyword")) {
        return "pgvector, halfvec, GraphRAG, rerank, Mastra";
      }
      if (lower.includes("summary") || lower.includes("topics and entities")) {
        return "Explains pgvector HNSW indexing and Mastra RAG pipelines.";
      }
      return "Matrix RAG Architecture Guide";
    });

    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      extractModel,
      vectorStore: new InMemoryRagVectorStore(8),
    });

    const res = await engine.ingestText({
      title: "Architecture",
      source: "docs://architecture.md",
      docType: "markdown",
      content:
        "# Matrix RAG\n\nMatrix uses pgvector halfvec(2304) HNSW indexing with Mastra GraphRAG and rerank().",
      extract: {
        title: true,
        summary: true,
        keywords: true,
        questions: true,
        keywordsCount: 5,
        questionsCount: 2,
      },
    });

    expect(res.skipped).toBe(false);
    expect(res.chunkCount).toBeGreaterThanOrEqual(1);
    expect(res.extractedMetadata?.enabled).toBe(true);
    expect(res.extractedMetadata?.fields).toEqual(["title", "summary", "keywords", "questions"]);
    expect(res.extractedMetadata?.documentTitle).toBe("Matrix RAG Architecture Guide");
    expect(res.extractedMetadata?.chunksWithSummary).toBeGreaterThanOrEqual(1);
    expect(res.extractedMetadata?.chunksWithKeywords).toBeGreaterThanOrEqual(1);
    expect(res.extractedMetadata?.chunksWithQuestions).toBeGreaterThanOrEqual(1);

    const queried = await engine.query({ query: "Matrix RAG", topK: 5, minSimilarity: 0 });
    expect(queried[0]?.metadata.documentTitle).toBe("Matrix RAG Architecture Guide");
    expect(String(queried[0]?.metadata.sectionSummary ?? "")).toContain("pgvector");
    expect(String(queried[0]?.metadata.excerptKeywords ?? "")).toContain("GraphRAG");
    expect(String(queried[0]?.metadata.questionsThisExcerptCanAnswer ?? "")).toContain("2304-dim");
  });

  test("MDocument.chunk({ extract }) falls back to plain chunking when LLM extraction fails", async () => {
    const embedder = makeMockEmbedder([]);
    const { store } = createFakeRagStore();
    const failingModel = {
      specificationVersion: "v2" as const,
      provider: "mock-fail",
      modelId: "mock-fail",
      supportedUrls: {},
      async doGenerate() {
        throw new Error("Simulated LLM outage");
      },
    } as unknown as MastraLanguageModel;

    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      extractModel: failingModel,
      vectorStore: new InMemoryRagVectorStore(8),
    });

    const res = await engine.ingestText({
      title: "Fallback Doc",
      source: "docs://fallback.md",
      content: "Fallback content must still be indexed even when extraction LLM is offline.",
      extract: true,
    });

    expect(res.skipped).toBe(false);
    expect(res.chunkCount).toBe(1);
    expect(res.extractedMetadata).toBeUndefined();
  });

  test("rerank() / rerankWithScorer() reorders candidates using semantic + vector + position weights", async () => {
    const embedder = makeMockEmbedder([
      ["alpha", [0.95, 0.31, 0, 0, 0, 0, 0, 0]],
      ["beta", [0.85, 0.52, 0, 0, 0, 0, 0, 0]],
      ["query", [1, 0, 0, 0, 0, 0, 0, 0]],
    ]);
    const { store } = createFakeRagStore();

    const scorer: RelevanceScoreProvider = {
      async getRelevanceScore(_query: string, text: string): Promise<number> {
        // Strongly prefer the "beta" chunk semantically even though "alpha" had higher vector cosine
        return text.includes("beta") ? 0.98 : 0.1;
      },
    };

    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      rerankScorer: scorer,
      dimension: 8,
      vectorStore: new InMemoryRagVectorStore(8),
    });

    await engine.ingestText({
      title: "Alpha Doc",
      source: "docs://alpha.md",
      content: "alpha generic overview without exact answer",
    });
    await engine.ingestText({
      title: "Beta Doc",
      source: "docs://beta.md",
      content: "beta exact solution for pgvector halfvec indexing",
    });

    // Without rerank: alpha wins on raw vector cosine
    const baseHits = await engine.query({ query: "query", topK: 2, rerank: false });
    expect(baseHits[0]?.title).toBe("Alpha Doc");

    // With @mastra/rag rerank: beta is promoted to #1 with rerank details attached
    const rerankedHits = await engine.query({
      query: "query",
      topK: 2,
      rerank: true,
      rerankWeights: { semantic: 0.8, vector: 0.15, position: 0.05 },
    });
    expect(rerankedHits[0]?.title).toBe("Beta Doc");
    const rerankMeta = rerankedHits[0]?.metadata.rerank as Record<string, number>;
    expect(rerankMeta).toBeDefined();
    expect(rerankMeta.semantic).toBeCloseTo(0.98, 2);
    expect(rerankMeta.score).toBeGreaterThan(0.7);
  });

  test("GraphRAG builds semantic graph, traverses via random walk, invalidates on mutation, and round-trips snapshots", async () => {
    // Craft 3 vectors: A & B are close (cosine ~0.92), B & C are close (cosine ~0.92), A & C moderate
    const embedder = makeMockEmbedder([
      ["node-a", [1, 0, 0, 0, 0, 0, 0, 0]],
      ["node-b", [0.92, 0.39, 0, 0, 0, 0, 0, 0]],
      ["node-c", [0.7, 0.71, 0, 0, 0, 0, 0, 0]],
      ["search-a", [1, 0, 0, 0, 0, 0, 0, 0]],
    ]);
    const { store } = createFakeRagStore();

    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      graphThreshold: 0.7,
      vectorStore: new InMemoryRagVectorStore(8),
    });

    await engine.ingestText({ title: "A", source: "docs://a.md", content: "node-a entry point" });
    await engine.ingestText({ title: "B", source: "docs://b.md", content: "node-b bridge chunk" });
    await engine.ingestText({ title: "C", source: "docs://c.md", content: "node-c second hop" });

    expect(engine.getGraphStats().dirty).toBe(true);

    const graphHits = await engine.query({
      query: "search-a",
      mode: "graph",
      topK: 3,
      randomWalkSteps: 80,
      restartProb: 0.2,
    });

    expect(graphHits.length).toBeGreaterThanOrEqual(2);
    expect(graphHits[0]?.metadata.retrievalMode).toBe("graph");

    const stats = engine.getGraphStats();
    expect(stats.dirty).toBe(false);
    expect(stats.nodeCount).toBe(3);
    expect(stats.edgeCount).toBeGreaterThanOrEqual(2);
    expect(stats.dimension).toBe(8);

    // Snapshot serialize / deserialize round-trip
    const snapshot = engine.exportGraphSnapshot();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.version).toBe(1);
    expect(snapshot?.nodes.length).toBe(3);

    const restoredStats = engine.importGraphSnapshot(snapshot!);
    expect(restoredStats.nodeCount).toBe(3);
    expect(restoredStats.dirty).toBe(false);

    // Deleting a document invalidates the graph cache
    await engine.deleteDocument("docs://c.md");
    expect(engine.getGraphStats().dirty).toBe(true);
  });

  test("createVectorQueryTool and createGraphRAGTool execute end-to-end against MatrixRagVectorStore", async () => {
    const embedder = makeMockEmbedder([
      ["markdown-note", [1, 0, 0, 0, 0, 0, 0, 0]],
      ["json-config", [0.95, 0.31, 0, 0, 0, 0, 0, 0]],
      ["lookup", [1, 0, 0, 0, 0, 0, 0, 0]],
    ]);
    const { store } = createFakeRagStore();
    const scorer: RelevanceScoreProvider = {
      async getRelevanceScore(_query, text) {
        return text.includes("markdown-note") ? 0.95 : 0.4;
      },
    };

    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      rerankScorer: scorer,
      dimension: 8,
      vectorStore: new InMemoryRagVectorStore(8),
    });

    await engine.ingestText({
      title: "Markdown Note",
      source: "docs://note.md",
      docType: "markdown",
      content: "markdown-note details about @mastra/rag createVectorQueryTool",
    });
    await engine.ingestText({
      title: "JSON Config",
      source: "docs://config.json",
      docType: "json",
      content: JSON.stringify({ key: "json-config", enabled: true }),
    });

    // 1. Official @mastra/rag createVectorQueryTool with filter + reranker
    const vectorTool = engine.createVectorQueryTool({
      id: "test_vector_query",
      enableFilter: true,
      includeSources: true,
      rerank: true,
    });

    const vectorResult = await vectorTool.execute!(
      {
        queryText: "lookup",
        topK: 5,
        filter: JSON.stringify({ docType: "markdown" }),
      },
      {} as never,
    );

    expect(vectorResult.relevantContext.length).toBe(1);
    expect(vectorResult.relevantContext[0]?.title).toBe("Markdown Note");
    expect(vectorResult.sources.length).toBe(1);

    // 2. Official @mastra/rag createGraphRAGTool
    const graphTool = engine.createGraphRAGTool({
      id: "test_graph_query",
      includeSources: true,
      threshold: 0.5,
      randomWalkSteps: 50,
    });

    const graphResult = await graphTool.execute!(
      {
        queryText: "lookup",
        topK: 2,
      },
      {} as never,
    );

    expect(graphResult.relevantContext.length).toBeGreaterThanOrEqual(1);
    expect(graphResult.sources.length).toBeGreaterThanOrEqual(1);
  });

  test("native RAG query tools ensure the missing vector index exists before querying", async () => {
    const embedder = makeMockEmbedder([["probe", [1, 0, 0, 0, 0, 0, 0, 0]]]);
    const { store } = createFakeRagStore();
    let createIndexCalls = 0;
    let queryCalls = 0;
    const vectorStore = {
      async createIndex() {
        createIndexCalls += 1;
        if (createIndexCalls === 1) throw new Error("temporary outage");
      },
      async query() {
        queryCalls += 1;
        return [];
      },
    } as unknown as ConstructorParameters<typeof MatrixRagEngine>[1]["vectorStore"];

    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      dimension: 8,
      vectorStore,
    });

    await expect(engine.ensureReady()).rejects.toThrow("temporary outage");
    const vectorTool = engine.createVectorQueryTool({ enableFilter: false });
    const graphTool = engine.createGraphRAGTool({});

    await vectorTool.execute!({ queryText: "probe", topK: 3 }, {} as never);
    expect(createIndexCalls).toBe(2);
    expect(queryCalls).toBeGreaterThanOrEqual(1);

    await graphTool.execute!({ queryText: "probe", topK: 3 }, {} as never);
    // The in-flight index creation promise is reused instead of recreating.
    expect(createIndexCalls).toBe(2);
    expect(queryCalls).toBeGreaterThanOrEqual(2);
  });

  test("REST routes /api/mastra/matrix/rag/* accept extract, mode=graph, rerank, and /graph endpoints", async () => {
    const embedder = makeMockEmbedder([
      ["graph-doc", [1, 0, 0, 0, 0, 0, 0, 0]],
      ["graph-peer", [0.95, 0.31, 0, 0, 0, 0, 0, 0]],
    ]);
    const { store } = createFakeRagStore();
    const scorer: RelevanceScoreProvider = {
      async getRelevanceScore() {
        return 0.9;
      },
    };
    const extractModel = makeMockLanguageModel(() => "Extracted Metadata");
    const ragEngine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      extractModel,
      rerankScorer: scorer,
      vectorStore: new InMemoryRagVectorStore(8),
    });

    const app = new Hono();
    registerMastraRoutes(app, "/api/mastra/matrix", {
      store,
      memoryEngine: {} as never,
      ragEngine,
      networkEngine: {} as never,
      evalsEngine: {} as never,
    });

    // Ingest with extract config
    const ingestRes = await app.request("/api/mastra/matrix/rag/ingest", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Graph Doc",
        content: "graph-doc content for GraphRAG",
        extract: { title: true, keywords: true, keywordsCount: 4 },
      }),
    });
    expect(ingestRes.status).toBe(200);
    const ingestJson = (await ingestRes.json()) as {
      chunkCount: number;
      extractedMetadata?: { enabled: boolean; fields: string[] };
    };
    expect(ingestJson.chunkCount).toBe(1);
    expect(ingestJson.extractedMetadata?.enabled).toBe(true);
    expect(ingestJson.extractedMetadata?.fields).toEqual(["title", "keywords"]);

    // Ingest second doc
    await ragEngine.ingestText({
      title: "Graph Peer",
      source: "manual://Graph Peer",
      content: "graph-peer related content",
    });

    // Rebuild graph and inspect stats via engine
    const rebuildJson = await ragEngine.buildGraph({ threshold: 0.5 });
    expect(rebuildJson.nodeCount).toBe(2);
    expect(rebuildJson.edgeCount).toBe(1);
    expect(rebuildJson.dirty).toBe(false);

    const graphStatsJson = ragEngine.getGraphStats();
    expect(graphStatsJson.nodeCount).toBe(2);

    // Query with mode=graph and rerank=true
    const queryRes = await app.request("/api/mastra/matrix/rag/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        query: "graph-doc",
        mode: "graph",
        rerank: true,
        rerankWeights: { semantic: 0.6, vector: 0.3, position: 0.1 },
        randomWalkSteps: 60,
        restartProb: 0.15,
        topK: 2,
      }),
    });
    expect(queryRes.status).toBe(200);
    const queryJson = (await queryRes.json()) as {
      mode: string;
      reranked: boolean;
      count: number;
    };
    expect(queryJson.mode).toBe("graph");
    expect(queryJson.reranked).toBe(true);
    expect(queryJson.count).toBeGreaterThanOrEqual(1);

    // Schema bounds validation
    expect(
      RagQueryRequestSchema.safeParse({ query: "q", mode: "graph", rerank: true }).success,
    ).toBe(true);
    expect(RagQueryRequestSchema.safeParse({ query: "q", mode: "invalid" }).success).toBe(false);
    expect(RagQueryRequestSchema.safeParse({ query: "q", randomWalkSteps: 5 }).success).toBe(false);
    expect(
      RagIngestRequestSchema.safeParse({
        content: "hello",
        extract: { title: true, summary: true, keywords: true, questions: true },
      }).success,
    ).toBe(true);
  });
});
