import type { MastraLanguageModel } from "@mastra/core/agent";
import type { RelevanceScoreProvider } from "@mastra/core/relevance";
import type { QueryResult } from "@mastra/core/vector";
import { type RerankResult, rerank, rerankWithScorer } from "@mastra/rag";
import type { RagSearchResult } from "@matrix-agent/core-infra";
import type { ModelTier, RagRerankWeights } from "@matrix-agent/shared-types";
import { DEFAULT_RERANK_WEIGHTS } from "./rag-types.ts";

/**
 * Adapts Matrix `RagSearchResult` candidates to `@mastra/rag` `rerank()` /
 * `rerankWithScorer()` and maps the reranked output back, falling back to the
 * base ordering if reranking fails.
 */
export async function rerankMatrixResults(args: {
  candidates: RagSearchResult[];
  query: string;
  options?: { topK?: number; weights?: RagRerankWeights; modelTier?: ModelTier };
  rerankScorerOverride?: RelevanceScoreProvider;
  rerankModelOverride?: MastraLanguageModel;
  resolveLanguageModel: (
    override: MastraLanguageModel | undefined,
    preferredTier?: ModelTier,
  ) => Promise<MastraLanguageModel | null>;
}): Promise<RagSearchResult[]> {
  const { candidates, query, options } = args;
  const topK = Math.min(Math.max(options?.topK ?? candidates.length, 1), 30);
  if (candidates.length <= 1) {
    return candidates.slice(0, topK);
  }

  const weights = {
    semantic: options?.weights?.semantic ?? DEFAULT_RERANK_WEIGHTS.semantic,
    vector: options?.weights?.vector ?? DEFAULT_RERANK_WEIGHTS.vector,
    position: options?.weights?.position ?? DEFAULT_RERANK_WEIGHTS.position,
  };

  const byId = new Map<string, RagSearchResult>();
  const queryResults: QueryResult[] = candidates.map((item) => {
    byId.set(item.chunkId, item);
    return {
      id: item.chunkId,
      score: item.similarity,
      metadata: {
        ...item.metadata,
        // `@mastra/rag` executeRerank reads `result.metadata.text`
        text: item.content,
        title: item.title,
        source: item.source,
        docType: item.docType,
        chunkIndex: item.chunkIndex,
        documentId: item.documentId,
      },
    };
  });

  try {
    let reranked: RerankResult[];
    if (args.rerankScorerOverride) {
      reranked = await rerankWithScorer({
        results: queryResults,
        query,
        scorer: args.rerankScorerOverride,
        options: { topK, weights },
      });
    } else {
      const model = await args.resolveLanguageModel(args.rerankModelOverride, options?.modelTier);
      if (!model) {
        return candidates.slice(0, topK);
      }
      reranked = await rerank(queryResults, query, model, { topK, weights });
    }

    return reranked
      .map((entry): RagSearchResult | null => {
        const original = byId.get(entry.result.id);
        if (!original) return null;
        return {
          ...original,
          similarity: Number(Math.max(0, Math.min(1, entry.score)).toFixed(4)),
          metadata: {
            ...original.metadata,
            rerank: {
              score: Number(entry.score.toFixed(4)),
              semantic: Number(entry.details.semantic.toFixed(4)),
              vector: Number(entry.details.vector.toFixed(4)),
              position: Number(entry.details.position.toFixed(4)),
              originalSimilarity: original.similarity,
            },
          },
        };
      })
      .filter((item): item is RagSearchResult => item !== null)
      .slice(0, topK);
  } catch (err) {
    console.warn(
      `[Matrix RAG] rerank() failed, falling back to base ranking: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return candidates.slice(0, topK);
  }
}
