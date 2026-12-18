import { afterAll, describe, expect, test } from "bun:test";
import type { RelevanceScoreProvider } from "@mastra/core/relevance";
import type { MastraEmbeddingModel, QueryResult } from "@mastra/core/vector";
import { GraphRAG, MDocument, rerankWithScorer } from "@mastra/rag";
import type {
  MatrixPostgresStore,
  RagChunkWithEmbedding,
  RagDocument,
  RagSearchResult,
  RagStats,
} from "@matrix-agent/core-infra";
import { EmbeddingProvider } from "@matrix-agent/core-infra";
import { Pool } from "pg";
import { createMatrixPgVector, type MatrixPgVector } from "../src/mastra/compat/pg-vector.ts";
import { MatrixRagEngine } from "../src/mastra/rag/mastra-rag.ts";
import { chunkRagDocument } from "../src/mastra/rag/rag-chunking.ts";
import { searchPgVectorLexical } from "../src/mastra/rag/rag-lexical-pg.ts";
import { rerankMatrixResults } from "../src/mastra/rag/rag-rerank.ts";
import { InMemoryRagVectorStore } from "./helpers/in-memory-rag-vector-store.ts";

function createMockEmbeddingModel(options: {
  provider: string;
  modelId: string;
  vectorFor: (text: string) => number[];
}): MastraEmbeddingModel<string> {
  return {
    specificationVersion: "v2",
    provider: options.provider,
    modelId: options.modelId,
    maxEmbeddingsPerCall: 32,
    supportsParallelCalls: true,
    async doEmbed({ values }) {
      return {
        embeddings: values.map(options.vectorFor),
        usage: { tokens: values.length * 4 },
      };
    },
  };
}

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
      const doc: RagDocument = {
        id: existing?.id ?? `doc-${seq++}`,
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
  return { store: store as unknown as MatrixPostgresStore, docs };
}

const ZH_DOC =
  "在 24GB 统一内存的 Apple M4 Pro 上，mlx-lm、mlx-vlm 与图像生成模型必须通过共享资源队列互斥调度，避免 Metal OOM 与交换分区抖动。";
const EN_DOC =
  "PostgreSQL pgvector limits standard vector HNSW indexes to 2000 dimensions. EmbeddingGemma-2 produces 2304-dimensional vectors, so MatrixPgVector stores halfvec(2304).";
const CODE_DOC =
  "export class SessionTurnQueue { async enqueueDurable(input: DurableEnqueueInput): Promise<DurableEnqueueResult> { /* persists queued user turn */ } }";

function fixedVectors(text: string): number[] {
  const lower = text.toLowerCase();
  if (lower.includes("统一内存") || lower.includes("metal omo") || lower.includes("互斥")) {
    return [1, 0, 0, 0, 0, 0, 0, 0];
  }
  if (lower.includes("halfvec") || lower.includes("pgvector") || lower.includes("2304")) {
    return [0, 1, 0, 0, 0, 0, 0, 0];
  }
  if (lower.includes("enqueueDurable".toLowerCase()) || lower.includes("sessionturnqueue")) {
    return [0, 0, 1, 0, 0, 0, 0, 0];
  }
  if (lower.includes("query")) return [1, 0, 0, 0, 0, 0, 0, 0];
  return [0, 0, 0, 0, 1, 0, 0, 0];
}

describe("RAG retrieval comparison without PostgreSQL (unit contract)", () => {
  test("Chinese, English, code identifier, filter, duplicate, no-hit and delete scenarios keep expected sources", async () => {
    const embedder = createMockEmbeddingModel({
      provider: "mock",
      modelId: "mock-embed-8d",
      vectorFor: fixedVectors,
    });
    const { store } = createFakeRagStore();
    const vectorStore = new InMemoryRagVectorStore(8);
    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      dimension: 8,
      vectorStore,
    });

    await engine.ingestText({
      title: "中文内存策略",
      source: "docs/zh/memory.md",
      content: ZH_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "zh" },
    });
    await engine.ingestText({
      title: "pgvector halfvec",
      source: "docs/en/halfvec.md",
      content: EN_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "en" },
    });
    await engine.ingestText({
      title: "turn-queue.ts",
      source: "ts-stack/packages/agent-server/src/turns/turn-queue.ts",
      content: CODE_DOC,
      chunkSize: 150,
      overlap: 20,
      metadata: { category: "code" },
    });

    const zhStart = performance.now();
    const zhHits = await engine.query({ query: "统一内存 互斥调度 Metal OOM", topK: 3 });
    const zhMs = performance.now() - zhStart;
    expect(zhHits[0]?.source).toBe("docs/zh/memory.md");
    expect(zhMs).toBeGreaterThanOrEqual(0);

    const enHits = await engine.query({ query: "halfvec 2304 pgvector", topK: 3 });
    expect(enHits[0]?.source).toBe("docs/en/halfvec.md");

    // Code identifier query is routed through the custom lexical leg.
    const codeHits = await engine.query({ query: "enqueueDurable", topK: 3 });
    expect(codeHits[0]?.source).toContain("turn-queue.ts");

    const filtered = await engine.query({
      query: "halfvec 2304 pgvector",
      topK: 3,
      filter: { category: "en" },
    });
    expect(filtered.every((hit) => hit.metadata.category === "en")).toBe(true);
    expect(filtered[0]?.source).toBe("docs/en/halfvec.md");

    const none = await engine.query({
      query: "zzzznonexistent token",
      topK: 3,
      minSimilarity: 0.99,
    });
    expect(none).toEqual([]);

    const firstDoc = await store.getRagDocumentBySource("docs/zh/memory.md");
    const duplicate = await engine.ingestText({
      title: "中文内存策略",
      source: "docs/zh/memory.md",
      content: ZH_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "zh" },
    });
    expect(duplicate.skipped).toBe(true);
    expect(duplicate.chunkCount).toBe(firstDoc?.chunkCount);

    expect(await engine.deleteDocument("docs/zh/memory.md")).toBe(true);
    const afterDelete = await engine.query({
      query: "统一内存 互斥调度 Metal OOM",
      topK: 5,
      sourcePrefix: "docs/zh/",
    });
    expect(afterDelete).toEqual([]);
  });

  test("chunkRagDocument matches native @mastra/rag MDocument chunking", async () => {
    const content = [
      "# Matrix RAG",
      "",
      "Matrix uses native MDocument chunking for markdown knowledge bases.",
      "",
      "## Retrieval",
      "",
      "Vector search, lexical search, rerank, and GraphRAG work together.",
    ].join("\n");
    const metadata = { source: "docs/parity.md" };
    const adapted = await chunkRagDocument({
      content,
      docType: "markdown",
      metadata,
      chunkSize: 80,
      overlap: 10,
      resolveLanguageModel: async () => null,
    });
    const nativeChunks = await MDocument.fromMarkdown(content.trim(), metadata).chunk({
      strategy: "markdown",
      maxSize: 80,
      overlap: 10,
    } as Parameters<ReturnType<typeof MDocument.fromMarkdown>["chunk"]>[0]);
    expect(adapted.chunks.map((chunk) => chunk.text)).toEqual(
      nativeChunks.map((chunk) => (chunk.text ?? "").trim()).filter(Boolean),
    );
    expect(adapted.extractedFields).toEqual([]);
  });

  test("dense query path matches native createVectorQueryTool candidates and filters", async () => {
    const embedder = createMockEmbeddingModel({
      provider: "mock",
      modelId: "mock-embed-8d",
      vectorFor: fixedVectors,
    });
    const { store } = createFakeRagStore();
    const vectorStore = new InMemoryRagVectorStore(8);
    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      dimension: 8,
      vectorStore,
    });
    await engine.ingestText({
      title: "pgvector halfvec",
      source: "docs/en/halfvec.md",
      content: EN_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "en" },
    });
    await engine.ingestText({
      title: "中文内存策略",
      source: "docs/zh/memory.md",
      content: ZH_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "zh" },
    });

    const engineHits = await engine.query({
      query: "halfvec 2304 pgvector",
      topK: 3,
      hybridFusion: false,
      filter: { category: "en" },
    });
    const nativeTool = engine.createVectorQueryTool({
      id: "parity_vector_query",
      enableFilter: true,
      includeSources: true,
    });
    const nativeResult = await nativeTool.execute!(
      {
        queryText: "halfvec 2304 pgvector",
        topK: 3,
        filter: JSON.stringify({ category: "en" }),
      },
      {} as never,
    );
    expect(
      nativeResult.relevantContext.map((meta: Record<string, unknown>) => meta.documentId),
    ).toEqual(engineHits.map((hit) => hit.documentId));
    expect(
      nativeResult.relevantContext.map((meta: Record<string, unknown>) => meta.source),
    ).toEqual(engineHits.map((hit) => hit.source));
  });

  test("rerank adapter preserves native rerankWithScorer ordering and scores", async () => {
    const candidates: RagSearchResult[] = [
      {
        chunkId: "a",
        documentId: "doc-a",
        source: "docs/a.md",
        title: "A",
        docType: "text",
        chunkIndex: 0,
        content: "alpha generic overview",
        similarity: 0.92,
        metadata: {},
      },
      {
        chunkId: "b",
        documentId: "doc-b",
        source: "docs/b.md",
        title: "B",
        docType: "text",
        chunkIndex: 0,
        content: "beta exact answer",
        similarity: 0.71,
        metadata: {},
      },
      {
        chunkId: "c",
        documentId: "doc-c",
        source: "docs/c.md",
        title: "C",
        docType: "text",
        chunkIndex: 0,
        content: "gamma supporting detail",
        similarity: 0.65,
        metadata: {},
      },
    ];
    const scorer: RelevanceScoreProvider = {
      async getRelevanceScore(_query, text) {
        return text.includes("beta") ? 0.98 : 0.2;
      },
    };
    const weights = { semantic: 0.7, vector: 0.2, position: 0.1 };
    const nativeInput: QueryResult[] = candidates.map((item) => ({
      id: item.chunkId,
      score: item.similarity,
      metadata: { ...item.metadata, text: item.content },
    }));
    const native = await rerankWithScorer({
      results: nativeInput,
      query: "query",
      scorer,
      options: { topK: 3, weights },
    });
    const adapted = await rerankMatrixResults({
      candidates,
      query: "query",
      options: { topK: 3, weights },
      rerankScorerOverride: scorer,
      resolveLanguageModel: async () => null,
    });
    expect(adapted.map((hit) => hit.chunkId)).toEqual(native.map((entry) => entry.result.id));
    adapted.forEach((hit, index) => {
      expect(hit.similarity).toBeCloseTo(native[index]!.score, 4);
    });
  });

  test("graph index stats match native @mastra/rag GraphRAG construction", async () => {
    const embedder = createMockEmbeddingModel({
      provider: "mock",
      modelId: "mock-embed-8d",
      vectorFor: fixedVectors,
    });
    const { store } = createFakeRagStore();
    const vectorStore = new InMemoryRagVectorStore(8);
    const engine = new MatrixRagEngine(store, {
      mastraEmbedder: embedder,
      dimension: 8,
      vectorStore,
    });
    const docs = [
      { title: "A", source: "docs://a.md", content: "node-a entry point" },
      { title: "B", source: "docs://b.md", content: "node-b bridge chunk" },
      { title: "C", source: "docs://c.md", content: "node-c second hop" },
    ];
    for (const doc of docs) await engine.ingestText(doc);
    const stats = await engine.buildGraph({ threshold: 0.7 });

    const native = new GraphRAG(8, 0.7);
    native.createGraph(
      docs.map((doc) => ({ text: doc.content, metadata: { source: doc.source } })),
      docs.map((doc) => ({ vector: fixedVectors(doc.content) })),
    );
    expect(stats.nodeCount).toBe(native.getNodes().length);
    expect(stats.edgeCount).toBe(Math.floor(native.getEdges().length / 2));
  });

  test("model switch replaces old vector-space chunks without cross-space residue", async () => {
    const { store } = createFakeRagStore();
    const vectorStore = new InMemoryRagVectorStore(8);
    const modelA = createMockEmbeddingModel({
      provider: "mock",
      modelId: "embed-a",
      vectorFor: () => [1, 0, 0, 0, 0, 0, 0, 0],
    });
    const modelB = createMockEmbeddingModel({
      provider: "mock",
      modelId: "embed-b",
      vectorFor: () => [0, 1, 0, 0, 0, 0, 0, 0],
    });
    const engineA = new MatrixRagEngine(store, {
      mastraEmbedder: modelA,
      dimension: 8,
      vectorStore,
    });
    const engineB = new MatrixRagEngine(store, {
      mastraEmbedder: modelB,
      dimension: 8,
      vectorStore,
    });
    const doc = {
      title: "Switch",
      source: "docs/switch/model.md",
      content: "vector space switch content",
      chunkSize: 200,
      overlap: 0,
    };
    const first = await engineA.ingestText(doc);
    expect(first.document.metadata.embedding).toMatchObject({ model: "embed-a" });
    const firstVersion = (first.document.metadata.embedding as { ingestVersion: string })
      .ingestVersion;

    const switched = await engineB.ingestText(doc);
    expect(switched.skipped).toBe(false);
    expect(switched.document.metadata.embedding).toMatchObject({ model: "embed-b" });
    const secondVersion = (switched.document.metadata.embedding as { ingestVersion: string })
      .ingestVersion;
    expect(secondVersion).not.toBe(firstVersion);

    const all = await vectorStore.query({
      indexName: engineB.getIndexName(),
      filter: { documentId: { $ne: null } },
      topK: 100,
    });
    expect(all.length).toBe(switched.chunkCount);
    expect(all.every((hit) => hit.metadata?.ingestVersion === secondVersion)).toBe(true);
    expect(all.every((hit) => hit.metadata?.embeddingModel === "embed-b")).toBe(true);
  });
});

const DATABASE_URL = process.env.OMNI_PG_INTEGRATION_URL?.trim() ?? "";
const pgEnabled = Boolean(DATABASE_URL);

describe.skipIf(!pgEnabled)("RAG comparison against isolated PostgreSQL + pgvector", () => {
  const prefix = `rag-compare-${crypto.randomUUID().slice(0, 8)}`;
  let pool: Pool;
  let store: MatrixPostgresStore;
  let vector: MatrixPgVector;
  let engine: MatrixRagEngine;

  afterAll(async () => {
    if (!pool) return;
    try {
      for (const source of [
        `${prefix}/zh.md`,
        `${prefix}/en.md`,
        `${prefix}/code.ts`,
        `${prefix}/dup.md`,
      ]) {
        await engine?.deleteDocument(source);
      }
    } finally {
      await vector?.disconnect().catch(() => {});
      await pool.end();
    }
  });

  test("fixed corpus/model/dimension/chunk/filter/topK scenarios record expected sources, counts and latency on real PG", async () => {
    const { MatrixPostgresStore } = await import("@matrix-agent/core-infra");
    pool = new Pool({ connectionString: DATABASE_URL, max: 6 });
    store = new MatrixPostgresStore(DATABASE_URL, undefined, pool);
    await store.migrate();
    vector = createMatrixPgVector({ DATABASE_URL });

    const embedder = new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });
    engine = new MatrixRagEngine(store, {
      embedder,
      allowedRoots: [process.cwd()],
      vectorStore: vector,
      lexicalSearch: (args) =>
        searchPgVectorLexical({
          pool,
          indexName: engine.getIndexName(),
          ...args,
        }),
    });

    const ingestStart = performance.now();
    const zh = await engine.ingestText({
      title: "中文统一内存",
      source: `${prefix}/zh.md`,
      content: ZH_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "zh", runPrefix: prefix },
    });
    const en = await engine.ingestText({
      title: "English halfvec",
      source: `${prefix}/en.md`,
      content: EN_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "en", runPrefix: prefix },
    });
    const code = await engine.ingestText({
      title: "turn-queue.ts",
      source: `${prefix}/code.ts`,
      content: CODE_DOC,
      chunkSize: 150,
      overlap: 20,
      metadata: { category: "code", runPrefix: prefix },
    });
    const ingestMs = performance.now() - ingestStart;
    expect(zh.chunkCount).toBeGreaterThanOrEqual(1);
    expect(en.chunkCount).toBeGreaterThanOrEqual(1);
    expect(code.chunkCount).toBeGreaterThanOrEqual(1);
    expect(ingestMs).toBeGreaterThanOrEqual(0);

    // Native index column must be halfvec(2304) from MatrixPgVector.
    const { rows: columnRows } = await pool.query<{ type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       WHERE c.relname = $1 AND a.attname = 'embedding' AND a.attnum > 0`,
      [engine.getIndexName()],
    );
    expect(columnRows[0]?.type).toContain("halfvec(2304)");

    const indexStats = await vector.describeIndex({ indexName: engine.getIndexName() });
    expect(indexStats.dimension).toBe(2304);
    expect(indexStats.count ?? 0).toBeGreaterThanOrEqual(
      zh.chunkCount + en.chunkCount + code.chunkCount,
    );

    const startZh = performance.now();
    const zhHits = await engine.query({
      query: "统一内存 互斥调度 Metal OOM",
      topK: 3,
      sourcePrefix: prefix,
    });
    const zhMs = performance.now() - startZh;
    expect(zhHits[0]?.source).toBe(`${prefix}/zh.md`);
    expect(zhMs).toBeGreaterThanOrEqual(0);

    const enHits = await engine.query({
      query: "halfvec 2304 pgvector",
      topK: 3,
      sourcePrefix: prefix,
      filter: { category: "en" },
    });
    expect(enHits[0]?.source).toBe(`${prefix}/en.md`);
    expect(enHits.every((hit) => hit.source.startsWith(prefix))).toBe(true);

    const codeHits = await engine.query({
      query: "enqueueDurable",
      topK: 3,
      sourcePrefix: prefix,
    });
    expect(codeHits[0]?.source).toBe(`${prefix}/code.ts`);

    const none = await engine.query({
      query: "zzzznonexistent token",
      topK: 3,
      sourcePrefix: prefix,
      minSimilarity: 0.99,
    });
    expect(none).toEqual([]);

    const dup = await engine.ingestText({
      title: "English halfvec",
      source: `${prefix}/en.md`,
      content: EN_DOC,
      chunkSize: 120,
      overlap: 20,
      metadata: { category: "en", runPrefix: prefix },
    });
    expect(dup.skipped).toBe(true);

    // Delete must remove vector rows from the real index (no residual chunks).
    expect(await engine.deleteDocument(`${prefix}/en.md`)).toBe(true);
    const afterDelete = await engine.query({
      query: "halfvec 2304 pgvector",
      topK: 5,
      sourcePrefix: prefix,
      filter: { category: "en" },
    });
    expect(afterDelete).toEqual([]);
    const residual = await vector.query({
      indexName: engine.getIndexName(),
      filter: { source: `${prefix}/en.md` },
      topK: 10,
    });
    expect(residual).toEqual([]);
  }, 60_000);
});
