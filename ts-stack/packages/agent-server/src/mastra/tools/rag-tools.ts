import type { ModelTier } from "@matrix-agent/shared-types";
import type { MatrixRagEngine } from "../../rag/mastra-rag.ts";

/**
 * Builds the native `@mastra/rag` RAG tools shared by Chat Agent and Agent
 * Network specialists. Both surfaces expose the same tool ids (`rag_vector_query`
 * and `rag_graph_query`), metadata filtering, source citations, and reranking.
 */
export function buildNativeRagTools(
  ragEngine: MatrixRagEngine | undefined,
  modelTier?: ModelTier,
): Record<string, any> {
  if (!ragEngine) return {};
  const tools: Record<string, any> = {};
  try {
    if (typeof ragEngine.createVectorQueryTool === "function") {
      tools.rag_vector_query = ragEngine.createVectorQueryTool({
        id: "rag_vector_query",
        enableFilter: true,
        includeSources: true,
        rerank: true,
        ...(modelTier ? { modelTier } : {}),
      });
    }
    if (typeof ragEngine.createGraphRAGTool === "function") {
      tools.rag_graph_query = ragEngine.createGraphRAGTool({
        id: "rag_graph_query",
        includeSources: true,
      });
    }
  } catch {
    // Gracefully omit when ragEngine is constructed without an embedder (e.g. unit tests)
  }
  return tools;
}
