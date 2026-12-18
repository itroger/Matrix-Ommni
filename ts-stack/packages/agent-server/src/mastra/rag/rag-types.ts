import type { MastraLanguageModel } from "@mastra/core/agent";
import type { RelevanceScoreProvider } from "@mastra/core/relevance";
import type { MastraEmbeddingModel, MastraVector, VectorFilter } from "@mastra/core/vector";
import type {
  EmbeddingProvider,
  ModelRouter,
  RagDocument,
  RagSearchResult,
} from "@matrix-agent/core-infra";
import type {
  ModelTier,
  RagExtractConfig,
  RagQueryMode,
  RagRerankWeights,
} from "@matrix-agent/shared-types";

export const MATRIX_RAG_INDEX_NAME = "matrix_rag_chunks";
export const MATRIX_RAG_LOCAL_HASH_INDEX_NAME = "matrix_rag_chunks_local_hash";

export const DEFAULT_GRAPH_THRESHOLD = 0.65;
export const DEFAULT_RERANK_WEIGHTS: Required<RagRerankWeights> = {
  semantic: 0.5,
  vector: 0.35,
  position: 0.15,
};

export type RagDocType = "markdown" | "text" | "json" | "html";

export type RagExtractInput = boolean | RagExtractConfig;

export interface IngestTextInput {
  title: string;
  content: string;
  source?: string;
  docType?: RagDocType;
  chunkSize?: number;
  overlap?: number;
  metadata?: Record<string, unknown>;
  /**
   * Enable LLM-based metadata extraction via `@mastra/rag` `MDocument.chunk({ extract })`.
   * Pass `true` to extract all four (title, summary, keywords, questions), or a granular
   * `RagExtractConfig` object.
   */
  extract?: RagExtractInput;
  /** Re-ingest even if the SHA-256 content hash matches the stored document. */
  force?: boolean;
}

export interface IngestTextResult {
  document: RagDocument;
  skipped: boolean;
  chunkCount: number;
  extractedMetadata?: {
    enabled: boolean;
    fields: string[];
    documentTitle?: string;
    chunksWithSummary: number;
    chunksWithKeywords: number;
    chunksWithQuestions: number;
  };
}

export interface IngestPathInput {
  targetPath: string;
  recursive?: boolean;
  maxFiles?: number;
  chunkSize?: number;
  overlap?: number;
  extract?: RagExtractInput;
  force?: boolean;
}

export interface IngestPathResult {
  targetPath: string;
  indexedCount: number;
  skippedCount: number;
  failedCount: number;
  totalChunks: number;
  files: Array<{
    source: string;
    title: string;
    status: "indexed" | "skipped" | "failed";
    chunkCount?: number;
    error?: string;
  }>;
}

export interface RagQueryOptions {
  query: string;
  topK?: number;
  minSimilarity?: number;
  sourcePrefix?: string;
  /** Retrieval mode: `"hybrid"` (dense vector + lexical/code/path RRF fusion) or `"graph"` (`@mastra/rag` GraphRAG random walk). */
  mode?: RagQueryMode;
  /**
   * Enable bilingual lexical + code-symbol + file-path RRF fusion on top of
   * `@mastra/rag` dense vector candidates (default: `true` in `"hybrid"` mode).
   * Set `false` to fall back to pure dense vector ranking.
   */
  hybridFusion?: boolean;
  /** Enable `@mastra/rag` `rerank()` semantic + vector + position reranking. */
  rerank?: boolean;
  rerankWeights?: RagRerankWeights;
  /** GraphRAG random walk steps (default 100). */
  randomWalkSteps?: number;
  /** GraphRAG restart probability (default 0.15). */
  restartProb?: number;
  /** GraphRAG cosine edge threshold (default 0.65). */
  graphThreshold?: number;
  /** Optional metadata filter for GraphRAG traversal. */
  filter?: Record<string, unknown>;
  /** Model tier used for LLM reranking (defaults to local; cloud requires explicit selection). */
  modelTier?: ModelTier;
}

export interface RagGraphStats {
  nodeCount: number;
  edgeCount: number;
  dimension: number;
  threshold: number;
  dirty: boolean;
  builtAt: string | null;
}

/**
 * Independent lexical retrieval leg (PostgreSQL full-text/LIKE search over the
 * `@mastra/pg` chunk metadata). When omitted, Matrix falls back to scanning
 * indexed chunks in the provided `MastraVector` test double.
 */
export type RagLexicalSearchFn = (args: {
  query: string;
  topK: number;
  filter?: Record<string, unknown>;
  sourcePrefix?: string;
}) => Promise<RagSearchResult[]>;

export interface MatrixRagEngineOptions {
  allowedRoots?: string[];
  embedder?: EmbeddingProvider;
  modelRouter?: ModelRouter;
  /** Default embedding dimension (defaults to embedder.getInfo().dimensions or EMBEDDING_DIM = 2304). */
  dimension?: number;
  /**
   * Native `@mastra/core/vector` `MastraVector` store (in production: the shared
   * `MatrixPgVector` from `MatrixMemoryEngine`; in tests: inject a test double).
   */
  vectorStore: MastraVector<VectorFilter>;
  /** Default cosine similarity threshold for GraphRAG edges (default 0.65). */
  graphThreshold?: number;
  /** Optional custom AI SDK V2 embedding model (mainly for tests). */
  mastraEmbedder?: MastraEmbeddingModel<string>;
  /** Optional custom LLM for `MDocument.chunk({ extract })` (mainly for tests). */
  extractModel?: MastraLanguageModel;
  /** Optional custom LLM for `@mastra/rag` `rerank()` (mainly for tests). */
  rerankModel?: MastraLanguageModel;
  /** Optional custom `RelevanceScoreProvider` for `rerankWithScorer()` (mainly for tests). */
  rerankScorer?: RelevanceScoreProvider;
  /** Independent lexical/code/path retrieval path (production: MatrixPgVector metadata search). */
  lexicalSearch?: RagLexicalSearchFn;
}

export interface CreateRagVectorToolOptions {
  id?: string;
  description?: string;
  enableFilter?: boolean;
  includeSources?: boolean;
  includeVectors?: boolean;
  /** Enable built-in `@mastra/rag` reranking inside `createVectorQueryTool`. */
  rerank?: boolean;
  rerankWeights?: RagRerankWeights;
  rerankTopK?: number;
  modelTier?: ModelTier;
}

export interface CreateRagGraphToolOptions {
  id?: string;
  description?: string;
  enableFilter?: boolean;
  includeSources?: boolean;
  dimension?: number;
  randomWalkSteps?: number;
  restartProb?: number;
  threshold?: number;
}
