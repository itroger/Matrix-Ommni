import type { MastraEmbeddingModel } from "@mastra/core/vector";
import type { EmbeddingProvider } from "@matrix-agent/core-infra";

/**
 * Adapts Matrix's dual-mode `EmbeddingProvider` (local MLX neural embeddings
 * with zero-dependency local hash fallback) to AI SDK's `EmbeddingModelV2<string>`
 * interface consumed by `@mastra/memory` and `@mastra/rag`.
 */
export function createMastraEmbeddingModel(
  embedder: EmbeddingProvider,
  input: "passage" | "query" = "passage",
): MastraEmbeddingModel<string> {
  return embedder.asEmbeddingModel(input);
}
