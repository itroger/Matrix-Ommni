import { describe, expect, test } from "bun:test";
import { EmbeddingProvider, loadCoreConfig } from "@matrix-agent/core-infra";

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
