import { afterEach, describe, expect, test } from "bun:test";
import type { Pool } from "pg";
import { EmbeddingProvider, loadCoreConfig, PgVectorStore } from "@matrix-agent/core-infra";

describe("EmbeddingProvider — mlx-embeddings local endpoint", () => {
  test("defaults to the local mlx-embeddings server on :8081", () => {
    const provider = new EmbeddingProvider(loadCoreConfig({}));
    const info = provider.getInfo();
    expect(info.endpoint).toBe("http://127.0.0.1:8081/v1/embeddings");
    expect(info.provider).toBe("custom-embeddings");
    expect(info.model).toBe("mlx-community/multilingual-e5-small-mlx");
    expect(info.dimensions).toBe(1536);
  });

  test("falls back to the local hash embedder when the key is empty", async () => {
    const provider = new EmbeddingProvider(loadCoreConfig({ EMBEDDING_API_KEY: "" }));
    const result = await provider.embed("hello world");
    expect(result.provider).toBe("local-fallback");
    expect(result.vector).toHaveLength(1536);
  });
});

describe("EmbeddingProvider — E5 query/passage prefixes", () => {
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

  test("E5 models get a 'passage: ' prefix for storage and 'query: ' for retrieval", async () => {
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

    expect(bodies[0]?.input[0]).toBe("passage: hello world");
    expect(bodies[1]?.input[0]).toBe("query: hello world");
  });

  test("already-prefixed text is not double-prefixed", async () => {
    const bodies = mockEmbeddingsEndpoint();
    const provider = new EmbeddingProvider({
      EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
      EMBEDDING_API_KEY: "test",
      EMBEDDING_MODEL: "mlx-community/multilingual-e5-small-mlx",
      EMBEDDING_DIMENSIONS: 3,
      EMBEDDING_TIMEOUT_MS: 500,
    });

    await provider.embed("query: hello world", { input: "query" });
    expect(bodies[0]?.input[0]).toBe("query: hello world");
  });

  test("non-E5 models get no prefix", async () => {
    const bodies = mockEmbeddingsEndpoint();
    const provider = new EmbeddingProvider({
      EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
      EMBEDDING_API_KEY: "test",
      EMBEDDING_MODEL: "text-embedding-3-small",
      EMBEDDING_DIMENSIONS: 3,
      EMBEDDING_TIMEOUT_MS: 500,
    });

    await provider.embed("hello world", { input: "query" });
    expect(bodies[0]?.input[0]).toBe("hello world");
  });

  test("local-fallback vectors never carry E5 prefixes", async () => {
    const provider = new EmbeddingProvider({
      EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
      EMBEDDING_API_KEY: "test",
      EMBEDDING_MODEL: "mlx-community/multilingual-e5-small-mlx",
      EMBEDDING_TIMEOUT_MS: 200,
    });
    // Unroutable endpoint → provider falls back to the local hash embedder.
    const result = await provider.embed("hello world", { input: "query" });
    expect(result.provider).toBe("local-fallback");
    expect(result.model).toBe("local-feature-hash-1536");
  });
});

describe("reindexAllEmbeddings — vector-space safety guard", () => {
  const unreachableProvider = new EmbeddingProvider({
    EMBEDDING_BASE_URL: "http://127.0.0.1:9/v1",
    EMBEDDING_API_KEY: "test",
    EMBEDDING_MODEL: "mlx-community/multilingual-e5-small-mlx",
    EMBEDDING_TIMEOUT_MS: 200,
  });

  test("refuses to reindex while the neural endpoint is down and writes nothing", async () => {
    const calls: Array<{ text: string }> = [];
    const fakePool = {
      query: async (text: string) => {
        calls.push({ text });
        return { rows: [] };
      },
      connect: async () => {
        throw new Error("connect must not be called when reindex is refused");
      },
    };
    const store = new PgVectorStore(
      "postgres://unused",
      unreachableProvider,
      fakePool as unknown as Pool,
    );

    // Warm the circuit breaker so the probe fails fast without network waits.
    await unreachableProvider.embed("warm-up");

    await expect(store.reindexAllEmbeddings()).rejects.toThrow(/Refusing to reindex/);
    // No row was ever written: only idempotent schema DDL ran before the guard.
    for (const call of calls) {
      expect(call.text).not.toContain("UPDATE rag_chunks");
      expect(call.text).not.toContain("UPDATE memory_entries");
    }
  });
});
