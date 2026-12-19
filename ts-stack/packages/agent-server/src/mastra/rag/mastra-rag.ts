import type { Tool } from "@mastra/core/tools";
import { resolve } from "node:path";
import type { MastraLanguageModel } from "@mastra/core/agent";
import { resolveModelConfig } from "@mastra/core/llm";
import type { RelevanceScoreProvider } from "@mastra/core/relevance";
import type { MastraEmbeddingModel, MastraVector, VectorFilter } from "@mastra/core/vector";
import { createGraphRAGTool, createVectorQueryTool, type RerankConfig } from "@mastra/rag";
import {
  EMBEDDING_DIM,
  type EmbeddingProvider,
  type MatrixPostgresStore,
  type ModelRouter,
  type RagDocument,
  type RagSearchResult,
  type RagStats,
} from "@matrix-agent/core-infra";
import {
  DEFAULT_MODEL_TIER,
  type ModelTier,
  type RagRerankWeights,
} from "@matrix-agent/shared-types";
import { buildLexicalCandidates, fuseDualPathRRF } from "./hybrid-retrieval.ts";
import { embedRagQuery, resolveRagVectorSpace } from "./rag-embeddings.ts";
import { ingestRagPath } from "./rag-files.ts";
import { MatrixGraphRagIndex } from "./rag-graph-index.ts";
import { ingestRagText } from "./rag-ingestion.ts";
import { rerankMatrixResults } from "./rag-rerank.ts";
import {
  type CreateRagGraphToolOptions,
  type CreateRagVectorToolOptions,
  DEFAULT_GRAPH_THRESHOLD,
  DEFAULT_RERANK_WEIGHTS,
  type IngestPathInput,
  type IngestPathResult,
  type IngestTextInput,
  type IngestTextResult,
  MATRIX_RAG_INDEX_NAME,
  MATRIX_RAG_LOCAL_HASH_INDEX_NAME,
  type MatrixRagEngineOptions,
  type RagGraphStats,
  type RagLexicalSearchFn,
  type RagQueryOptions,
} from "./rag-types.ts";

export {
  type CreateRagGraphToolOptions,
  type CreateRagVectorToolOptions,
  type IngestPathInput,
  type IngestPathResult,
  type IngestTextInput,
  type IngestTextResult,
  MATRIX_RAG_INDEX_NAME,
  MATRIX_RAG_LOCAL_HASH_INDEX_NAME,
  type MatrixRagEngineOptions,
  type RagDocType,
  type RagExtractInput,
  type RagGraphStats,
  type RagQueryOptions,
} from "./rag-types.ts";

/**
 * Local Knowledge Base RAG Engine powered by `@mastra/rag`:
 * - `MDocument` multi-format chunking + LLM metadata extraction (`rag-chunking.ts`)
 * - `rerank()` / `rerankWithScorer()` semantic + vector + position reranking (`rag-rerank.ts`)
 * - `GraphRAG` semantic graph + random-walk traversal (`rag-graph-index.ts`)
 * - File path guard + ingestion orchestration (`rag-files.ts`, `rag-ingestion.ts`)
 * - `createVectorQueryTool` & `createGraphRAGTool` backed by a `MastraVector`
 * - PostgreSQL catalog + pgvector (`halfvec(2304)` HNSW) hybrid retrieval
 */
export class MatrixRagEngine {
  private readonly store: MatrixPostgresStore;
  private readonly allowedRoots: string[];
  private readonly embedder?: EmbeddingProvider;
  private readonly modelRouter?: ModelRouter;
  private readonly mastraEmbedder?: MastraEmbeddingModel<string>;
  private readonly vectorStore: MastraVector<VectorFilter>;
  private readonly extractModelOverride?: MastraLanguageModel;
  private readonly rerankModelOverride?: MastraLanguageModel;
  private readonly rerankScorerOverride?: RelevanceScoreProvider;
  private readonly lexicalSearch?: RagLexicalSearchFn;

  private vectorIndexReady: Promise<void> | null = null;
  private readonly graphIndex: MatrixGraphRagIndex;

  constructor(store: MatrixPostgresStore, options?: MatrixRagEngineOptions) {
    this.store = store;
    this.allowedRoots = (
      options?.allowedRoots?.length ? options.allowedRoots : [process.cwd()]
    ).map((root) => resolve(root));
    this.embedder = options?.embedder;
    this.modelRouter = options?.modelRouter;
    const dimension =
      options?.dimension ?? options?.embedder?.getInfo().dimensions ?? EMBEDDING_DIM;
    this.graphIndex = new MatrixGraphRagIndex(
      dimension,
      options?.graphThreshold ?? DEFAULT_GRAPH_THRESHOLD,
    );
    this.mastraEmbedder =
      options?.mastraEmbedder ??
      // `input: "query"` applies E5 / EmbeddingGemma query prefixes expected by
      // @mastra/rag tools.
      (options?.embedder ? options.embedder.asEmbeddingModel("query") : undefined);
    if (!options?.vectorStore) {
      throw new Error(
        "MatrixRagEngine requires a MastraVector store (e.g. MatrixPgVector in production or a test double in tests).",
      );
    }
    this.vectorStore = options.vectorStore;
    this.extractModelOverride = options?.extractModel;
    this.rerankModelOverride = options?.rerankModel;
    this.rerankScorerOverride = options?.rerankScorer;
    this.lexicalSearch = options?.lexicalSearch;
  }

  /** Returns the active vector index name, isolating explicit local-hash mode from neural embeddings. */
  getIndexName(): string {
    if (this.embedder?.getInfo().mode === "local-fallback") {
      return MATRIX_RAG_LOCAL_HASH_INDEX_NAME;
    }
    return MATRIX_RAG_INDEX_NAME;
  }

  private getActiveVectorSpace() {
    return resolveRagVectorSpace({
      embedder: this.embedder,
      mastraEmbedder: this.mastraEmbedder,
      dimension: this.graphIndex.dimension,
    });
  }

  private async ensureVectorIndex(dimension = this.graphIndex.dimension): Promise<void> {
    if (!this.vectorIndexReady) {
      this.vectorIndexReady = this.vectorStore
        .createIndex({
          indexName: this.getIndexName(),
          dimension,
          metric: "cosine",
          // Native `@mastra/pg` PgVector btree metadata indexes for fast
          // documentId / source / ingestVersion filtering on updates & deletes.
          metadataIndexes: ["documentId", "source", "ingestVersion"],
        } as Parameters<MastraVector<VectorFilter>["createIndex"]>[0])
        .catch((err) => {
          this.vectorIndexReady = null;
          throw err;
        });
    }
    return this.vectorIndexReady;
  }

  /**
   * Ensures the active pgvector index/table exists before any query path runs.
   * `@mastra/rag`'s native query tools talk to the vector store directly, so
   * without this an un-ingested database fails every Research Agent retrieval
   * with `relation "matrix_rag_chunks" does not exist`.
   */
  async ensureReady(): Promise<void> {
    await this.ensureVectorIndex(this.graphIndex.dimension);
  }

  private withEnsuredVectorIndex<Input, Output>(
    tool: Tool<Input, Output, unknown, unknown> & {
      execute: NonNullable<Tool<Input, Output, unknown, unknown>["execute"]>;
    },
  ) {
    const execute = tool.execute.bind(tool);
    tool.execute = async (input, context) => {
      await this.ensureReady();
      return execute(input, context);
    };
    return tool;
  }

  /** Marks the in-memory `GraphRAG` index stale so the next graph query rebuilds it. */
  invalidateGraph(): void {
    this.graphIndex.invalidate();
  }

  /**
   * Runs the lexical/code/path retrieval leg. Production injects the
   * PostgreSQL metadata searcher; offline/test stores scan their chunks
   * independently of the dense vector candidate window.
   */
  private async runLexicalPath(args: {
    query: string;
    topK: number;
    filter?: Record<string, unknown>;
    sourcePrefix?: string;
  }): Promise<RagSearchResult[]> {
    if (this.lexicalSearch) {
      return this.lexicalSearch(args);
    }
    const hasFilter = Boolean(args.filter && Object.keys(args.filter).length > 0);
    const hits = await this.vectorStore.query({
      indexName: this.getIndexName(),
      filter: (hasFilter ? args.filter : { documentId: { $ne: null } }) as VectorFilter,
      topK: 500,
    });
    const chunks: RagSearchResult[] = hits
      .map((hit) => {
        const meta = (hit.metadata ?? {}) as Record<string, unknown>;
        return {
          chunkId: hit.id,
          documentId: String(meta.documentId ?? ""),
          source: String(meta.source ?? ""),
          title: String(meta.title ?? ""),
          docType: String(meta.docType ?? "text"),
          chunkIndex: Number(meta.chunkIndex ?? 0),
          content: String(meta.text ?? ""),
          similarity: 0,
          metadata: meta,
        };
      })
      .filter((item) => !args.sourcePrefix || item.source.startsWith(args.sourcePrefix));
    return buildLexicalCandidates(chunks, args.query, Math.min(Math.max(args.topK, 1), 200));
  }

  private async resolveLanguageModel(
    override: MastraLanguageModel | undefined,
    preferredTier?: ModelTier,
  ): Promise<MastraLanguageModel | null> {
    if (override) return override;
    if (!this.modelRouter) return null;
    const tier: ModelTier = preferredTier ?? DEFAULT_MODEL_TIER;
    const candidates: ModelTier[] = tier === "local" ? ["local"] : [tier, "local"];
    for (const candidate of candidates) {
      try {
        const model = this.modelRouter.resolve(candidate, "chat", undefined, {
          priority: "background-memory",
        }).model;
        const resolved = await resolveModelConfig(model);
        if (resolved.specificationVersion !== "v1") return resolved;
      } catch {
        // Try the next available tier.
      }
    }
    return null;
  }

  async ingestText(input: IngestTextInput): Promise<IngestTextResult> {
    return ingestRagText(
      {
        store: this.store,
        embedder: this.embedder,
        mastraEmbedder: this.mastraEmbedder,
        vectorStore: this.vectorStore,
        extractModelOverride: this.extractModelOverride,
        getIndexName: () => this.getIndexName(),
        getVectorSpaceKey: () => this.getActiveVectorSpace().key,
        getDimension: () => this.graphIndex.dimension,
        setDimension: (dimension) => {
          this.graphIndex.dimension = dimension;
        },
        ensureVectorIndex: (dimension) => this.ensureVectorIndex(dimension),
        resolveLanguageModel: (override, preferredTier) =>
          this.resolveLanguageModel(override, preferredTier),
        invalidateGraph: () => this.invalidateGraph(),
      },
      input,
    );
  }

  async ingestPath(input: IngestPathInput): Promise<IngestPathResult> {
    return ingestRagPath(this.allowedRoots, input, (next) => this.ingestText(next));
  }

  async rerankResults(
    candidates: RagSearchResult[],
    query: string,
    options?: {
      topK?: number;
      weights?: RagRerankWeights;
      modelTier?: ModelTier;
    },
  ): Promise<RagSearchResult[]> {
    return rerankMatrixResults({
      candidates,
      query,
      options,
      rerankScorerOverride: this.rerankScorerOverride,
      rerankModelOverride: this.rerankModelOverride,
      resolveLanguageModel: (override, preferredTier) =>
        this.resolveLanguageModel(override, preferredTier),
    });
  }

  async buildGraph(options?: {
    threshold?: number;
    maxNodes?: number;
    sourcePrefix?: string;
  }): Promise<RagGraphStats> {
    return this.graphIndex.rebuild({
      vectorStore: this.vectorStore,
      indexName: this.getIndexName(),
      ensureVectorIndex: (dimension) => this.ensureVectorIndex(dimension),
      threshold: options?.threshold ?? this.graphIndex.threshold,
      maxNodes: options?.maxNodes,
      sourcePrefix: options?.sourcePrefix,
    });
  }

  getGraphStats(): RagGraphStats {
    return this.graphIndex.getStats();
  }

  exportGraphSnapshot() {
    return this.graphIndex.exportSnapshot();
  }

  importGraphSnapshot(
    snapshot: Parameters<MatrixGraphRagIndex["importSnapshot"]>[0],
  ): RagGraphStats {
    return this.graphIndex.importSnapshot(snapshot);
  }

  async queryGraph(options: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    randomWalkSteps?: number;
    restartProb?: number;
    threshold?: number;
    sourcePrefix?: string;
    filter?: Record<string, unknown>;
    rerank?: boolean;
    rerankWeights?: RagRerankWeights;
    modelTier?: ModelTier;
  }): Promise<RagSearchResult[]> {
    const query = options.query.trim();
    if (!query) return [];

    const topK = Math.min(Math.max(options.topK ?? 6, 1), 30);
    const minSimilarity = options.minSimilarity ?? 0;
    const requestedThreshold = options.threshold ?? this.graphIndex.threshold;

    if (this.graphIndex.needsRebuild(requestedThreshold)) {
      await this.buildGraph({ threshold: requestedThreshold });
    }
    if (!this.graphIndex.hasNodes()) {
      return [];
    }

    const queryVector = await embedRagQuery(
      {
        embedder: this.embedder,
        mastraEmbedder: this.mastraEmbedder,
        dimension: this.graphIndex.dimension,
      },
      query,
    );

    if (queryVector.length !== this.graphIndex.dimension) {
      // Fallback to native MastraVector query if the graph dimension differs from query vector dimension
      return this.query({
        query,
        topK,
        minSimilarity,
        sourcePrefix: options.sourcePrefix,
        filter: options.filter,
        mode: "hybrid",
      });
    }

    const candidateTopK = options.rerank ? Math.min(Math.max(topK * 3, 12), 30) : topK * 2;
    const rankedNodes = this.graphIndex.rank({
      queryVector,
      topK: candidateTopK,
      randomWalkSteps: options.randomWalkSteps,
      restartProb: options.restartProb,
      filter: options.filter,
    });

    let results: RagSearchResult[] = rankedNodes
      .map((node): RagSearchResult => {
        const meta = (node.metadata ?? {}) as Record<string, unknown>;
        return {
          chunkId: String(meta.chunkId ?? node.id),
          documentId: String(meta.documentId ?? ""),
          source: String(meta.source ?? ""),
          title: String(meta.title ?? "Untitled"),
          docType: String(meta.docType ?? "text"),
          chunkIndex: Number(meta.chunkIndex ?? 0),
          content: node.content,
          similarity: Number(Math.max(0, Math.min(1, node.score)).toFixed(4)),
          metadata: {
            ...meta,
            retrievalMode: "graph",
            graphScore: Number(node.score.toFixed(4)),
          },
        };
      })
      .filter((item) => {
        if (options.sourcePrefix && !item.source.startsWith(options.sourcePrefix)) {
          return false;
        }
        return item.similarity >= minSimilarity;
      });

    if (options.rerank && results.length > 1) {
      results = await this.rerankResults(results, query, {
        topK,
        weights: options.rerankWeights,
        modelTier: options.modelTier,
      });
    }

    return results.slice(0, topK);
  }

  async query(options: RagQueryOptions): Promise<RagSearchResult[]> {
    if (options.mode === "graph") {
      return this.queryGraph({
        query: options.query,
        topK: options.topK,
        minSimilarity: options.minSimilarity,
        randomWalkSteps: options.randomWalkSteps,
        restartProb: options.restartProb,
        threshold: options.graphThreshold,
        sourcePrefix: options.sourcePrefix,
        filter: options.filter,
        rerank: options.rerank,
        rerankWeights: options.rerankWeights,
        modelTier: options.modelTier,
      });
    }

    const topK = Math.min(Math.max(options.topK ?? 6, 1), 30);
    const useHybridFusion = options.hybridFusion !== false;
    const fetchTopK = options.rerank ? Math.min(Math.max(topK * 3, 12), 30) : topK;
    const vectorCandidateTopK = useHybridFusion
      ? Math.min(Math.max(fetchTopK * 3, 24), 60)
      : options.sourcePrefix
        ? Math.min(fetchTopK * 3, 60)
        : fetchTopK;
    const minSimilarity = options.minSimilarity ?? 0;

    // Start the lexical leg immediately so it overlaps the embedding model
    // call (the second path does not depend on the query vector).
    const lexicalPromise: Promise<RagSearchResult[]> = useHybridFusion
      ? this.runLexicalPath({
          query: options.query,
          topK: vectorCandidateTopK,
          filter: options.filter,
          sourcePrefix: options.sourcePrefix,
        }).catch((err) => {
          console.warn(
            `[Matrix RAG] lexical retrieval leg failed, continuing with dense path: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return [];
        })
      : Promise.resolve([]);

    const queryVector = await embedRagQuery(
      {
        embedder: this.embedder,
        mastraEmbedder: this.mastraEmbedder,
        dimension: this.graphIndex.dimension,
      },
      options.query,
    );
    await this.ensureVectorIndex(queryVector.length || this.graphIndex.dimension);

    const vectorHits = await this.vectorStore.query({
      indexName: this.getIndexName(),
      queryVector,
      topK: vectorCandidateTopK,
      ...(options.filter && Object.keys(options.filter).length > 0
        ? { filter: options.filter as VectorFilter }
        : {}),
    });

    const mappedHits: RagSearchResult[] = vectorHits
      .map((hit) => {
        const meta = (hit.metadata ?? {}) as Record<string, unknown>;
        return {
          chunkId: hit.id,
          documentId: String(meta.documentId ?? ""),
          source: String(meta.source ?? ""),
          title: String(meta.title ?? ""),
          docType: String(meta.docType ?? "text"),
          chunkIndex: Number(meta.chunkIndex ?? 0),
          content: String(meta.text ?? ""),
          similarity: hit.score,
          metadata: meta,
        };
      })
      .filter((item) => {
        if (options.sourcePrefix && !item.source.startsWith(options.sourcePrefix)) {
          return false;
        }
        return true;
      });

    const lexicalHits = await lexicalPromise;
    const baseResults: RagSearchResult[] = useHybridFusion
      ? fuseDualPathRRF(mappedHits, lexicalHits, options.query, {
          minSimilarity,
          lexicalCandidateLimit: fetchTopK,
        }).slice(0, fetchTopK)
      : mappedHits.filter((item) => item.similarity >= minSimilarity).slice(0, fetchTopK);

    if (options.rerank && baseResults.length > 1) {
      return this.rerankResults(baseResults, options.query, {
        topK,
        weights: options.rerankWeights,
        modelTier: options.modelTier,
      });
    }

    return baseResults.slice(0, topK);
  }

  createVectorQueryTool(options?: CreateRagVectorToolOptions) {
    if (!this.mastraEmbedder) {
      throw new Error(
        "MatrixRagEngine.createVectorQueryTool() requires an EmbeddingProvider or mastraEmbedder.",
      );
    }

    let reranker: RerankConfig | undefined;
    if (options?.rerank) {
      // Synchronous tool construction cannot await Mastra's model resolver, so
      // only pre-wrapped models / scorers can back the built-in reranker here.
      const rerankerModel = this.rerankScorerOverride ?? this.rerankModelOverride;
      if (rerankerModel) {
        reranker = {
          model: rerankerModel,
          options: {
            topK: options.rerankTopK,
            weights: options.rerankWeights ?? DEFAULT_RERANK_WEIGHTS,
          },
        };
      }
    }

    return this.withEnsuredVectorIndex(
      createVectorQueryTool({
        id: options?.id ?? "rag_vector_query",
        description:
          options?.description ??
          "Search the local @mastra/rag pgvector knowledge base using vector similarity, optional metadata filtering, and LLM reranking.",
        vectorStore: this.vectorStore,
        indexName: this.getIndexName(),
        model: this.mastraEmbedder,
        enableFilter: options?.enableFilter ?? true,
        includeSources: options?.includeSources ?? true,
        includeVectors: options?.includeVectors ?? false,
        ...(reranker ? { reranker } : {}),
      }),
    );
  }

  createGraphRAGTool(options?: CreateRagGraphToolOptions) {
    if (!this.mastraEmbedder) {
      throw new Error(
        "MatrixRagEngine.createGraphRAGTool() requires an EmbeddingProvider or mastraEmbedder.",
      );
    }

    return this.withEnsuredVectorIndex(
      createGraphRAGTool({
        id: options?.id ?? "rag_graph_query",
        description:
          options?.description ??
          "Traverse the local @mastra/rag knowledge base using GraphRAG (semantic graph + random walk with restart) to find multi-hop related chunks.",
        vectorStore: this.vectorStore,
        indexName: this.getIndexName(),
        model: this.mastraEmbedder,
        enableFilter: options?.enableFilter ?? false,
        includeSources: options?.includeSources ?? true,
        graphOptions: {
          dimension: options?.dimension ?? this.graphIndex.dimension,
          randomWalkSteps: options?.randomWalkSteps ?? 100,
          restartProb: options?.restartProb ?? 0.15,
          threshold: options?.threshold ?? this.graphIndex.threshold,
        },
      }),
    );
  }

  async listDocuments(limit = 100): Promise<RagDocument[]> {
    return this.store.listRagDocuments(limit);
  }

  async deleteDocument(idOrSource: string): Promise<boolean> {
    const existingBySource = await this.store
      .getRagDocumentBySource?.(idOrSource)
      .catch(() => null);
    const targetDocId = existingBySource?.id ?? idOrSource;
    const docMeta =
      existingBySource?.metadata &&
      typeof existingBySource.metadata.embedding === "object" &&
      existingBySource.metadata.embedding !== null
        ? (existingBySource.metadata.embedding as Record<string, unknown>)
        : undefined;
    const indexName =
      typeof docMeta?.indexName === "string" ? docMeta.indexName : this.getIndexName();

    // Delete vectors first and surface failures so orphaned chunks are never
    // left behind silently when removing a document.
    await this.vectorStore.deleteVectors({
      indexName,
      filter: { documentId: targetDocId },
    });

    const deleted = await this.store.deleteRagDocument(idOrSource);
    if (deleted) {
      this.invalidateGraph();
    }
    return deleted;
  }

  async getStats(): Promise<RagStats> {
    const storeStats = await this.store.getRagStats();
    try {
      const indexStats = await this.vectorStore.describeIndex({
        indexName: this.getIndexName(),
      });
      return {
        documentCount: storeStats.documentCount,
        chunkCount: indexStats.count ?? storeStats.chunkCount,
      };
    } catch {
      return storeStats;
    }
  }

  /**
   * Re-embeds all chunks in the active `@mastra/rag` `MastraVector` index
   * using the active `EmbeddingProvider`, refusing to write if a configured neural
   * endpoint is currently unreachable.
   */
  async reindexAllEmbeddings(): Promise<{
    provider: string;
    model: string;
    ragChunksUpdated: number;
  }> {
    if (!this.embedder) {
      throw new Error("Reindexing requires an EmbeddingProvider.");
    }
    const info = this.embedder.getInfo();
    const allowFallback = info.mode === "local-fallback";
    let probe: Awaited<ReturnType<EmbeddingProvider["embed"]>>;
    try {
      probe = await this.embedder.embed("probe", { input: "passage", allowFallback });
    } catch (err) {
      throw new Error(`Refusing to reindex: ${err instanceof Error ? err.message : String(err)}`);
    }
    if ((info.endpoint || info.mode === "neural") && probe.provider === "local-fallback") {
      throw new Error(
        `Refusing to reindex: neural embedding endpoint (${info.model}) is unreachable and fell back to local-fallback.`,
      );
    }

    const indexName = this.getIndexName();
    // Surface index read failures instead of treating them as an empty index,
    // which would make the reindex endpoint report a successful 0-chunk update.
    const indexStats = await this.vectorStore.describeIndex({ indexName });
    const count = indexStats.count ?? 0;
    if (count === 0) {
      this.invalidateGraph();
      return { provider: probe.provider, model: probe.model, ragChunksUpdated: 0 };
    }

    const dim = indexStats.dimension || probe.vector.length || EMBEDDING_DIM;
    // Metadata-only query (no query vector): fetches every indexed chunk
    // instead of relying on an approximate HNSW nearest-neighbour probe.
    // Do not cap topK: capping would silently leave chunks past the cap in the
    // old vector space, breaking knowledge-base completeness after a model switch.
    const existing = await this.vectorStore.query({
      indexName,
      filter: { documentId: { $ne: null } },
      topK: Math.max(count, 1),
    });

    const texts = existing.map((hit) => String(hit.metadata?.text ?? ""));
    if (texts.length === 0) {
      this.invalidateGraph();
      return { provider: probe.provider, model: probe.model, ragChunksUpdated: 0 };
    }

    const batch = await this.embedder.embedBatch(texts, { input: "passage", allowFallback });
    if ((info.endpoint || info.mode === "neural") && batch.provider === "local-fallback") {
      throw new Error(
        "Refusing to reindex: embedding degraded to local-fallback mid-flight; no vectors were written.",
      );
    }
    const actualDim = batch.vectors[0]?.length || dim;
    const vectorSpace = `${info.mode}:${batch.provider}:${batch.model}:${actualDim}`;
    await this.ensureVectorIndex(actualDim);
    await this.vectorStore.upsert({
      indexName,
      ids: existing.map((hit) => hit.id),
      vectors: batch.vectors,
      metadata: existing.map((hit) => ({
        ...(hit.metadata ?? {}),
        embeddingProvider: batch.provider,
        embeddingModel: batch.model,
        embeddingDimensions: actualDim,
        vectorSpace,
      })),
    });
    this.invalidateGraph();
    return {
      provider: batch.provider,
      model: batch.model,
      ragChunksUpdated: existing.length,
    };
  }
}
