import { afterEach, describe, expect, test } from "bun:test";
import {
  EmbeddingProvider,
  loadCoreConfig,
  type MatrixPostgresStore,
} from "@matrix-agent/core-infra";
import {
  MATRIX_RAG_INDEX_NAME,
  MATRIX_RAG_LOCAL_HASH_INDEX_NAME,
  MatrixRagEngine,
} from "../src/mastra/rag/mastra-rag.ts";
import { InMemoryRagVectorStore } from "./helpers/in-memory-rag-vector-store.ts";

describe("EmbeddingProvider — MLX Swift embeddings local endpoint", () => {
  test("defaults to the local MLX Swift embeddings server on :8084", () => {
    const provider = new EmbeddingProvider(loadCoreConfig({}));
    const info = provider.getInfo();
    expect(info.endpoint).toBe("http://127.0.0.1:8084/v1/embeddings");
    expect(info.provider).toBe("custom-embeddings");
    expect(info.model).toBe("mlx-community/embeddinggemma-2-8bit");
    expect(info.dimensions).toBe(2304);
  });

  test("falls back to the local hash embedder when the key is empty", async () => {
    const provider = new EmbeddingProvider(loadCoreConfig({ EMBEDDING_API_KEY: "" }));
    const result = await provider.embed("hello world");
    expect(result.provider).toBe("local-fallback");
    expect(result.vector).toHaveLength(2304);
  });
});

describe("EmbeddingProvider — model-native prompts", () => {
  const originalFetch = globalThis.fetch;

  function mockEmbeddingsEndpoint() {
    const bodies: Array<{ input: string[]; model?: string }> = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as { input: string[]; model?: string });
      return new Response(
        JSON.stringify({
          object: "list",
          data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }],
          model: "mock",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;
    return bodies;
  }

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("does not add E5 prefixes; the embedding server owns task prompts", async () => {
    const bodies = mockEmbeddingsEndpoint();
    const provider = new EmbeddingProvider({
      EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
      EMBEDDING_API_KEY: "test",
      EMBEDDING_MODEL: "mlx-community/multilingual-e5-small-mlx",
      EMBEDDING_DIMENSIONS: 3,
      EMBEDDING_TIMEOUT_MS: 500,
    });

    await provider.embed("hello world");
    await provider.embed("hello world", { input: "query" });

    expect(bodies[0]?.input[0]).toBe("hello world");
    expect(bodies[1]?.input[0]).toBe("hello world");
  });

  test("local-fallback vectors use the hash embedder", async () => {
    const provider = new EmbeddingProvider({
      EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
      EMBEDDING_API_KEY: "test",
      EMBEDDING_MODEL: "mlx-community/multilingual-e5-small-mlx",
      EMBEDDING_TIMEOUT_MS: 200,
    });
    // Unroutable endpoint → provider falls back to the local hash embedder.
    const result = await provider.embed("hello world", { input: "query" });
    expect(result.provider).toBe("local-fallback");
    expect(result.model).toBe("local-feature-hash-2304");
  });
});

describe("reindexAllEmbeddings — vector-space safety guard", () => {
  const unreachableProvider = new EmbeddingProvider({
    EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
    EMBEDDING_API_KEY: "test",
    EMBEDDING_MODEL: "mlx-community/multilingual-e5-small-mlx",
    EMBEDDING_TIMEOUT_MS: 200,
  });

  test("reindexes every chunk beyond the legacy 10,000 cap without truncation", async () => {
    const totalChunks = 10_005;
    const vectorStore = new InMemoryRagVectorStore(2);
    const ids = Array.from({ length: totalChunks }, (_, idx) => `doc-1:chunk:${idx}`);
    await vectorStore.upsert({
      indexName: MATRIX_RAG_INDEX_NAME,
      ids,
      vectors: ids.map(() => [0, 1]),
      metadata: ids.map((_id, idx) => ({
        documentId: "doc-1",
        chunkIndex: idx,
        text: `chunk ${idx}`,
        embeddingProvider: "legacy",
        embeddingModel: "legacy-v1",
      })),
    });

    let embeddedCount = 0;
    const fakeProvider = {
      getInfo: () => ({
        mode: "neural" as const,
        provider: "fake-embeddings",
        model: "fake-v2",
        dimensions: 2,
        endpoint: "http://127.0.0.1:9/v1/embeddings",
      }),
      embed: async () => ({
        vector: [1, 0],
        provider: "fake-embeddings",
        model: "fake-v2",
      }),
      embedBatch: async (texts: string[]) => {
        embeddedCount += texts.length;
        return {
          vectors: texts.map(() => [1, 0]),
          provider: "fake-embeddings",
          model: "fake-v2",
        };
      },
      asEmbeddingModel: () => ({
        specificationVersion: "v2" as const,
        provider: "fake-embeddings",
        modelId: "fake-v2",
        maxEmbeddingsPerCall: 32,
        supportsParallelCalls: true,
        doEmbed: async ({ values }: { values: string[] }) => ({
          embeddings: values.map(() => [1, 0]),
          usage: { tokens: values.length },
        }),
      }),
    } as unknown as EmbeddingProvider;

    const engine = new MatrixRagEngine({} as unknown as MatrixPostgresStore, {
      embedder: fakeProvider,
      vectorStore,
      dimension: 2,
    });

    const result = await engine.reindexAllEmbeddings();
    expect(result.ragChunksUpdated).toBe(totalChunks);
    expect(embeddedCount).toBe(totalChunks);

    const updated = await vectorStore.query({
      indexName: MATRIX_RAG_INDEX_NAME,
      filter: { documentId: "doc-1" },
      topK: totalChunks,
    });
    expect(updated).toHaveLength(totalChunks);
    expect(
      updated.every(
        (hit) =>
          hit.metadata?.embeddingProvider === "fake-embeddings" &&
          hit.metadata?.embeddingModel === "fake-v2",
      ),
    ).toBe(true);
  });

  test("surfaces index read errors instead of reporting a successful empty reindex", async () => {
    const fakeProvider = {
      getInfo: () => ({
        mode: "neural" as const,
        provider: "fake-embeddings",
        model: "fake-v2",
        dimensions: 2,
        endpoint: "http://127.0.0.1:9/v1/embeddings",
      }),
      embed: async () => ({
        vector: [1, 0],
        provider: "fake-embeddings",
        model: "fake-v2",
      }),
      embedBatch: async () => ({
        vectors: [],
        provider: "fake-embeddings",
        model: "fake-v2",
      }),
      asEmbeddingModel: () => ({
        specificationVersion: "v2" as const,
        provider: "fake-embeddings",
        modelId: "fake-v2",
        maxEmbeddingsPerCall: 32,
        supportsParallelCalls: true,
        doEmbed: async ({ values }: { values: string[] }) => ({
          embeddings: values.map(() => [1, 0]),
          usage: { tokens: values.length },
        }),
      }),
    } as unknown as EmbeddingProvider;
    const vectorStore = new InMemoryRagVectorStore(2);
    vectorStore.describeIndex = async () => {
      throw new Error("pgvector index read failed");
    };

    const engine = new MatrixRagEngine({} as unknown as MatrixPostgresStore, {
      embedder: fakeProvider,
      vectorStore,
      dimension: 2,
    });

    await expect(engine.reindexAllEmbeddings()).rejects.toThrow(/pgvector index read failed/);
  });

  test("refuses to reindex while the neural endpoint is down and writes nothing", async () => {
    const fakeStore = {
      embedder: unreachableProvider,
    } as unknown as MatrixPostgresStore;
    const engine = new MatrixRagEngine(fakeStore, {
      embedder: unreachableProvider,
      vectorStore: new InMemoryRagVectorStore(),
    });

    // Warm the circuit breaker so the probe fails fast without network waits.
    await unreachableProvider.embed("warm-up");

    await expect(engine.reindexAllEmbeddings()).rejects.toThrow(/Refusing to reindex/);
  });

  test("refuses normal ingestText and query while neural endpoint is down, writing nothing", async () => {
    let upsertDocCalls = 0;
    const fakeStore = {
      getRagDocumentBySource: async () => null,
      upsertRagDocument: async () => {
        upsertDocCalls += 1;
        throw new Error("should not be called when embedding fails");
      },
    } as unknown as MatrixPostgresStore;
    const vectorStore = new InMemoryRagVectorStore();
    const engine = new MatrixRagEngine(fakeStore, {
      embedder: unreachableProvider,
      vectorStore,
    });

    await expect(
      engine.ingestText({
        title: "Outage Test",
        source: "docs://outage.md",
        content: "This must not pollute the neural index.",
      }),
    ).rejects.toThrow(/unavailable|local-fallback/);

    expect(upsertDocCalls).toBe(0);
    const stats = await vectorStore.describeIndex({ indexName: MATRIX_RAG_INDEX_NAME });
    expect(stats.count).toBe(0);

    await expect(engine.query({ query: "outage test" })).rejects.toThrow(
      /unavailable|local-fallback/,
    );
  });

  test("isolates explicit local-hash mode into its own index separate from neural index", async () => {
    const hashProvider = new EmbeddingProvider(loadCoreConfig({ EMBEDDING_API_KEY: "" }));
    const docs = new Map<string, any>();
    const fakeStore = {
      getRagDocumentBySource: async (source: string) => docs.get(source) ?? null,
      upsertRagDocument: async (input: any) => {
        const doc = {
          id: docs.get(input.source)?.id ?? crypto.randomUUID(),
          ...input,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        docs.set(input.source, doc);
        return doc;
      },
    } as unknown as MatrixPostgresStore;
    const vectorStore = new InMemoryRagVectorStore();
    const engine = new MatrixRagEngine(fakeStore, {
      embedder: hashProvider,
      vectorStore,
    });

    expect(engine.getIndexName()).toBe(MATRIX_RAG_LOCAL_HASH_INDEX_NAME);
    const res = await engine.ingestText({
      title: "Hash Mode Doc",
      source: "docs://hash.md",
      content: "Explicit hash mode stays isolated from neural vectors.",
    });
    expect(res.skipped).toBe(false);

    const hashStats = await vectorStore.describeIndex({
      indexName: MATRIX_RAG_LOCAL_HASH_INDEX_NAME,
    });
    const neuralStats = await vectorStore.describeIndex({ indexName: MATRIX_RAG_INDEX_NAME });
    expect(hashStats.count).toBeGreaterThan(0);
    expect(neuralStats.count).toBe(0);
  });
});

describe("RAG document-vector write & delete consistency", () => {
  test("update embedding failure preserves old document & vectors and allows retry", async () => {
    let failEmbed = false;
    const docs = new Map<string, any>();
    const fakeStore = {
      getRagDocumentBySource: async (source: string) => docs.get(source) ?? null,
      upsertRagDocument: async (input: any) => {
        const doc = {
          id: docs.get(input.source)?.id ?? "doc-1",
          ...input,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        docs.set(input.source, doc);
        return doc;
      },
      deleteRagDocument: async (idOrSource: string) => {
        for (const [k, v] of docs.entries()) {
          if (v.id === idOrSource || k === idOrSource) {
            docs.delete(k);
            return true;
          }
        }
        return false;
      },
    } as unknown as MatrixPostgresStore;

    const mastraEmbedder = {
      specificationVersion: "v2" as const,
      provider: "mock-neural",
      modelId: "mock-v1",
      maxEmbeddingsPerCall: 32,
      supportsParallelCalls: true,
      doEmbed: async ({ values }: { values: string[] }) => {
        if (failEmbed) throw new Error("transient embedding outage");
        return { embeddings: values.map(() => [1, 0, 0, 0]), usage: { tokens: values.length } };
      },
    };
    const vectorStore = new InMemoryRagVectorStore(4);
    const engine = new MatrixRagEngine(fakeStore, { mastraEmbedder, vectorStore, dimension: 4 });

    // 1. Initial ingest succeeds
    const first = await engine.ingestText({
      title: "Doc v1",
      source: "docs://consistency.md",
      content: "Initial stable content v1.",
    });
    expect(first.skipped).toBe(false);
    const oldHash = first.document.contentHash;

    // 2. Update fails during embedding -> old doc & old vectors stay intact
    failEmbed = true;
    await expect(
      engine.ingestText({
        title: "Doc v2",
        source: "docs://consistency.md",
        content: "Updated content v2 that fails embedding.",
      }),
    ).rejects.toThrow(/transient embedding outage/);

    expect(docs.get("docs://consistency.md")?.contentHash).toBe(oldHash);
    const hitsAfterFailure = await vectorStore.query({
      indexName: MATRIX_RAG_INDEX_NAME,
      queryVector: [1, 0, 0, 0],
      topK: 10,
    });
    expect(hitsAfterFailure.length).toBe(1);
    expect(hitsAfterFailure[0]?.metadata?.text).toContain("Initial stable content v1");

    // 3. Recovery retry succeeds and replaces old vectors cleanly
    failEmbed = false;
    const retry = await engine.ingestText({
      title: "Doc v2",
      source: "docs://consistency.md",
      content: "Updated content v2 that fails embedding.",
    });
    expect(retry.skipped).toBe(false);
    const hitsAfterRetry = await vectorStore.query({
      indexName: MATRIX_RAG_INDEX_NAME,
      queryVector: [1, 0, 0, 0],
      topK: 10,
    });
    expect(hitsAfterRetry.length).toBe(1);
    expect(hitsAfterRetry[0]?.metadata?.text).toContain("Updated content v2");
  });

  test("deleteDocument surfaces vector deletion errors without silently dropping catalog row", async () => {
    const docs = new Map<string, any>([
      [
        "docs://del.md",
        {
          id: "doc-del-1",
          source: "docs://del.md",
          title: "To Delete",
          docType: "markdown",
          contentHash: "abc",
          chunkCount: 1,
          metadata: {},
        },
      ],
    ]);
    let deleteRowCalled = false;
    const fakeStore = {
      getRagDocumentBySource: async (source: string) => docs.get(source) ?? null,
      deleteRagDocument: async () => {
        deleteRowCalled = true;
        return true;
      },
    } as unknown as MatrixPostgresStore;

    const vectorStore = new InMemoryRagVectorStore(4);
    vectorStore.deleteVectors = async () => {
      throw new Error("pgvector delete failed");
    };
    const engine = new MatrixRagEngine(fakeStore, { vectorStore, dimension: 4 });

    await expect(engine.deleteDocument("docs://del.md")).rejects.toThrow(/pgvector delete failed/);
    expect(deleteRowCalled).toBe(false);
  });
});
