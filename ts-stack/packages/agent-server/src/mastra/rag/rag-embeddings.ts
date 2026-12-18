import type { MastraEmbeddingModel } from "@mastra/core/vector";
import type { EmbeddingProvider } from "@matrix-agent/core-infra";

export interface RagEmbeddingContext {
  embedder?: EmbeddingProvider;
  mastraEmbedder?: MastraEmbeddingModel<string>;
  dimension: number;
}

export interface EmbeddedPassages {
  vectors: number[][];
  provider: string;
  model: string;
  dimensions: number;
  vectorSpace: string;
}

export function resolveRagVectorSpace(
  ctx: RagEmbeddingContext,
): ReturnType<EmbeddingProvider["getVectorSpace"]> {
  if (ctx.embedder) {
    return ctx.embedder.getVectorSpace();
  }
  const provider = ctx.mastraEmbedder?.provider ?? "custom";
  const model = ctx.mastraEmbedder?.modelId ?? "custom";
  return {
    mode: "neural",
    provider,
    model,
    dimensions: ctx.dimension,
    key: `neural:${provider}:${model}:${ctx.dimension}`,
  };
}

export async function embedRagPassages(
  ctx: RagEmbeddingContext,
  texts: string[],
): Promise<EmbeddedPassages> {
  const space = resolveRagVectorSpace(ctx);
  if (texts.length === 0) {
    return {
      vectors: [],
      provider: space.provider,
      model: space.model,
      dimensions: space.dimensions,
      vectorSpace: space.key,
    };
  }
  if (ctx.embedder) {
    const info = ctx.embedder.getInfo();
    const batch = await ctx.embedder.embedBatch(texts, {
      input: "passage",
      allowFallback: info.mode === "local-fallback",
    });
    if ((info.endpoint || info.mode === "neural") && batch.provider === "local-fallback") {
      throw new Error(
        `Refusing to write RAG vectors: neural embedding endpoint (${info.model}) degraded to local-fallback.`,
      );
    }
    const dimensions = batch.vectors[0]?.length || info.dimensions;
    return {
      vectors: batch.vectors,
      provider: batch.provider,
      model: batch.model,
      dimensions,
      vectorSpace: `${info.mode}:${batch.provider}:${batch.model}:${dimensions}`,
    };
  }
  if (ctx.mastraEmbedder) {
    const { embeddings } = await ctx.mastraEmbedder.doEmbed({ values: texts });
    const dimensions = embeddings[0]?.length || ctx.dimension;
    return {
      vectors: embeddings,
      provider: space.provider,
      model: space.model,
      dimensions,
      vectorSpace: `neural:${space.provider}:${space.model}:${dimensions}`,
    };
  }
  throw new Error("RAG ingestion requires an EmbeddingProvider or mastraEmbedder.");
}

export async function embedRagQuery(ctx: RagEmbeddingContext, query: string): Promise<number[]> {
  if (ctx.embedder) {
    const info = ctx.embedder.getInfo();
    const embedded = await ctx.embedder.embed(query, {
      input: "query",
      allowFallback: info.mode === "local-fallback",
    });
    if ((info.endpoint || info.mode === "neural") && embedded.provider === "local-fallback") {
      throw new Error(
        `Refusing to query neural RAG index: embedding endpoint (${info.model}) degraded to local-fallback.`,
      );
    }
    return embedded.vector;
  }
  if (ctx.mastraEmbedder) {
    const { embeddings } = await ctx.mastraEmbedder.doEmbed({ values: [query] });
    return embeddings[0] ?? [];
  }
  throw new Error("RAG query requires an EmbeddingProvider or mastraEmbedder.");
}
