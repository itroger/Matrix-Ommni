import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { MastraLanguageModel } from "@mastra/core/agent";
import { resolveModelConfig } from "@mastra/core/llm";
import type { RelevanceScoreProvider } from "@mastra/core/relevance";
import {
  MastraVector,
  type MastraEmbeddingModel,
  type QueryResult,
  type VectorFilter,
} from "@mastra/core/vector";
import {
  createGraphRAGTool,
  createVectorQueryTool,
  GraphRAG,
  MDocument,
  rerank,
  rerankWithScorer,
  type ExtractParams,
  type GraphRAGSnapshot,
  type RerankConfig,
  type RerankResult,
} from "@mastra/rag";
import { createMastraEmbeddingModel } from "../memory/mastra-memory.ts";
import { fuseVectorAndLexicalRRF } from "./hybrid-retrieval.ts";
import {
  assertPathInsideRoots,
  EMBEDDING_DIM,
  isSensitiveFilePath,
  type EmbeddingProvider,
  type ModelRouter,
  type MatrixPostgresStore,
  type RagDocument,
  type RagSearchResult,
  type RagStats,
} from "@matrix-agent/core-infra";
import type {
  ModelTier,
  RagExtractConfig,
  RagQueryMode,
  RagRerankWeights,
} from "@matrix-agent/shared-types";

export const MATRIX_RAG_INDEX_NAME = "matrix_rag_chunks";
export const MATRIX_RAG_LOCAL_HASH_INDEX_NAME = "matrix_rag_chunks_local_hash";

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
  /** Model tier used for LLM reranking (defaults to `"cloud-fast"` with local fallback). */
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

const DEFAULT_ALLOWED_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".swift",
  ".json",
  ".yaml",
  ".yml",
  ".sql",
  ".sh",
  ".html",
  ".htm",
  ".py",
  ".rs",
  ".go",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".build",
  ".swiftpm",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
]);

const MAX_FILE_BYTES = 512 * 1024; // 512 KB per file
const DEFAULT_GRAPH_THRESHOLD = 0.65;
const DEFAULT_RERANK_WEIGHTS: Required<RagRerankWeights> = {
  semantic: 0.5,
  vector: 0.35,
  position: 0.15,
};

/**
 * True when `filePath` — or the file a symlink ultimately points at — matches
 * the shared sensitive-file rules (`.env*`, `*.pem`, `*.key`, `id_*`,
 * `~/.aws/credentials`, `~/.config/opencode/opencode.json`, …). Such files
 * must never be chunked into embeddings, otherwise their contents would leak
 * back out through `/rag/query`.
 */
function isSensitiveIngestTarget(filePath: string): boolean {
  if (isSensitiveFilePath(filePath)) return true;
  try {
    return isSensitiveFilePath(realpathSync(filePath));
  } catch {
    return false;
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function inferDocType(filePath: string): RagDocType {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".md" || ext === ".mdx") return "markdown";
  if (ext === ".json") return "json";
  if (ext === ".html" || ext === ".htm") return "html";
  return "text";
}

/**
 * Adapts Matrix's `EmbeddingProvider` to an AI SDK V2 `EmbeddingModel` using
 * `input: "query"` (for E5 / EmbeddingGemma query prefixes) as consumed by
 * `@mastra/rag`'s `createVectorQueryTool` and `createGraphRAGTool`.
 */
export function createRagQueryEmbeddingModel(
  embedder: EmbeddingProvider,
): MastraEmbeddingModel<string> {
  return createMastraEmbeddingModel(embedder, "query");
}

function normalizeExtractConfig(extract?: RagExtractInput): RagExtractConfig | null {
  if (!extract) return null;
  if (extract === true) {
    return {
      title: true,
      summary: true,
      keywords: true,
      questions: true,
    };
  }
  if (!extract.title && !extract.summary && !extract.keywords && !extract.questions) {
    return null;
  }
  return extract;
}

/**
 * Local Knowledge Base RAG Engine powered by `@mastra/rag`:
 * - `MDocument` multi-format chunking + LLM metadata extraction (`extractParams`:
 *   title, summary, keywords, Q&A pairs)
 * - `rerank()` / `rerankWithScorer()` semantic + vector + position reranking
 * - `GraphRAG` semantic graph construction + random-walk traversal + snapshots
 * - `createVectorQueryTool` & `createGraphRAGTool` backed by `MatrixRagVectorStore`
 * - PostgreSQL `pgvector` (`halfvec(2304)` HNSW) hybrid retrieval (`MatrixPostgresStore`)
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

  private vectorIndexReady: Promise<void> | null = null;
  private graphRag: GraphRAG | null = null;
  private graphDirty = true;
  private graphThreshold: number;
  private graphDimension: number;
  private graphBuiltAt: string | null = null;

  constructor(store: MatrixPostgresStore, options?: MatrixRagEngineOptions) {
    this.store = store;
    this.allowedRoots = (options?.allowedRoots?.length
      ? options.allowedRoots
      : [process.cwd()]
    ).map((root) => resolve(root));
    this.embedder = options?.embedder;
    this.modelRouter = options?.modelRouter;
    this.graphThreshold = options?.graphThreshold ?? DEFAULT_GRAPH_THRESHOLD;
    this.graphDimension =
      options?.dimension ?? options?.embedder?.getInfo().dimensions ?? EMBEDDING_DIM;
    this.mastraEmbedder =
      options?.mastraEmbedder ??
      (options?.embedder ? createRagQueryEmbeddingModel(options.embedder) : undefined);
    if (!options?.vectorStore) {
      throw new Error(
        "MatrixRagEngine requires a MastraVector store (e.g. MatrixPgVector in production or a test double in tests).",
      );
    }
    this.vectorStore = options.vectorStore;
    this.extractModelOverride = options?.extractModel;
    this.rerankModelOverride = options?.rerankModel;
    this.rerankScorerOverride = options?.rerankScorer;
  }

  /** Returns the active vector index name, isolating explicit local-hash mode from neural embeddings. */
  getIndexName(): string {
    if (this.embedder?.getInfo().mode === "local-fallback") {
      return MATRIX_RAG_LOCAL_HASH_INDEX_NAME;
    }
    return MATRIX_RAG_INDEX_NAME;
  }

  /** Returns the native `MastraVector` (`MatrixPgVector` in production) backing RAG chunks. */
  getVectorStore(): MastraVector<VectorFilter> {
    return this.vectorStore;
  }

  private getActiveVectorSpace() {
    if (this.embedder) {
      return this.embedder.getVectorSpace();
    }
    const provider = this.mastraEmbedder?.provider ?? "custom";
    const model = this.mastraEmbedder?.modelId ?? "custom";
    return {
      mode: "neural" as const,
      provider,
      model,
      dimensions: this.graphDimension,
      key: `neural:${provider}:${model}:${this.graphDimension}`,
    };
  }

  private async ensureVectorIndex(dimension = this.graphDimension): Promise<void> {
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

  private async embedPassages(texts: string[]): Promise<{
    vectors: number[][];
    provider: string;
    model: string;
    dimensions: number;
    vectorSpace: string;
  }> {
    const space = this.getActiveVectorSpace();
    if (texts.length === 0) {
      return {
        vectors: [],
        provider: space.provider,
        model: space.model,
        dimensions: space.dimensions,
        vectorSpace: space.key,
      };
    }
    if (this.embedder) {
      const info = this.embedder.getInfo();
      const batch = await this.embedder.embedBatch(texts, {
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
    if (this.mastraEmbedder) {
      const { embeddings } = await this.mastraEmbedder.doEmbed({ values: texts });
      const dimensions = embeddings[0]?.length || this.graphDimension;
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

  private async embedQueryText(query: string): Promise<number[]> {
    if (this.embedder) {
      const info = this.embedder.getInfo();
      const embedded = await this.embedder.embed(query, {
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
    if (this.mastraEmbedder) {
      const { embeddings } = await this.mastraEmbedder.doEmbed({ values: [query] });
      return embeddings[0] ?? [];
    }
    throw new Error("RAG query requires an EmbeddingProvider or mastraEmbedder.");
  }

  /** Marks the in-memory `GraphRAG` index stale so the next graph query rebuilds it. */
  invalidateGraph(): void {
    this.graphDirty = true;
  }

  private async resolveLanguageModel(
    override: MastraLanguageModel | undefined,
    preferredTier?: ModelTier,
  ): Promise<MastraLanguageModel | null> {
    if (override) return override;
    if (!this.modelRouter) return null;
    const tier: ModelTier = preferredTier ?? "cloud-fast";
    const candidates: ModelTier[] = tier === "local" ? ["local"] : [tier, "local"];
    for (const candidate of candidates) {
      try {
        const model = this.modelRouter.resolve(candidate, "chat").model;
        const resolved = await resolveModelConfig(model);
        if (resolved.specificationVersion !== "v1") return resolved;
      } catch {
        // Try the next available tier.
      }
    }
    return null;
  }

  private buildExtractParams(
    config: RagExtractConfig,
    llm: MastraLanguageModel,
  ): { extractParams: ExtractParams; fields: string[] } {
    const extractParams: ExtractParams = {};
    const fields: string[] = [];

    if (config.title) {
      extractParams.title = { llm, nodes: 5 };
      fields.push("title");
    }
    if (config.summary) {
      extractParams.summary = { llm, summaries: ["self"] };
      fields.push("summary");
    }
    if (config.keywords) {
      extractParams.keywords = { llm, keywords: config.keywordsCount ?? 5 };
      fields.push("keywords");
    }
    if (config.questions) {
      extractParams.questions = { llm, questions: config.questionsCount ?? 3 };
      fields.push("questions");
    }

    return { extractParams, fields };
  }

  private async chunkDocument(
    content: string,
    docType: RagDocType,
    metadata: Record<string, unknown>,
    chunkSize = 700,
    overlap = 100,
    extract?: RagExtractInput,
  ): Promise<{
    chunks: Array<{ text: string; metadata: Record<string, unknown> }>;
    extractedFields: string[];
  }> {
    const trimmed = content.trim();
    if (!trimmed) return { chunks: [], extractedFields: [] };

    const extractConfig = normalizeExtractConfig(extract);
    let extractParams: ExtractParams | undefined;
    let extractedFields: string[] = [];

    if (extractConfig) {
      const llm = await this.resolveLanguageModel(this.extractModelOverride, extractConfig.modelTier);
      if (llm) {
        const built = this.buildExtractParams(extractConfig, llm);
        if (built.fields.length > 0) {
          extractParams = built.extractParams;
          extractedFields = built.fields;
        }
      }
    }

    const createMDoc = (type: RagDocType): MDocument => {
      switch (type) {
        case "markdown":
          return MDocument.fromMarkdown(trimmed, metadata);
        case "json":
          return MDocument.fromJSON(trimmed, metadata);
        case "html":
          return MDocument.fromHTML(trimmed, metadata);
        default:
          return MDocument.fromText(trimmed, metadata);
      }
    };

    const strategy =
      docType === "markdown"
        ? "markdown"
        : docType === "json"
          ? "json"
          : docType === "html"
            ? "html"
            : "recursive";

    const runChunk = async (
      type: RagDocType,
      strat: "markdown" | "json" | "html" | "recursive",
      withExtract: ExtractParams | undefined,
    ) => {
      const mdoc = createMDoc(type);
      const docs = await mdoc.chunk({
        strategy: strat,
        maxSize: chunkSize,
        overlap,
        ...(withExtract ? { extract: withExtract } : {}),
      } as Parameters<typeof mdoc.chunk>[0]);

      return docs
        .map((d) => ({
          text: (d.text ?? "").trim(),
          metadata: { ...metadata, ...(d.metadata ?? {}) },
        }))
        .filter((c) => c.text.length > 0);
    };

    try {
      const validChunks = await runChunk(docType, strategy, extractParams);
      if (validChunks.length > 0) {
        return { chunks: validChunks, extractedFields };
      }
    } catch (err) {
      // If specialized parser failed with extract, try recursive WITH extract first;
      // if extraction itself failed (e.g. LLM unreachable), fall back to plain chunking.
      if (extractParams) {
        try {
          const validWithExtract = await runChunk("text", "recursive", extractParams);
          if (validWithExtract.length > 0) {
            return { chunks: validWithExtract, extractedFields };
          }
        } catch (extractErr) {
          console.warn(
            `[Matrix RAG] LLM metadata extraction failed, falling back to plain chunking: ${
              extractErr instanceof Error ? extractErr.message : String(extractErr)
            }`,
          );
        }
      } else {
        console.warn(
          `[Matrix RAG] Specialized ${docType} chunker failed, falling back to recursive: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }

      const fallbackChunks = await runChunk("text", "recursive", undefined);
      if (fallbackChunks.length > 0) {
        return { chunks: fallbackChunks, extractedFields: [] };
      }
    }

    return { chunks: [{ text: trimmed, metadata }], extractedFields: [] };
  }

  async ingestText(input: IngestTextInput): Promise<IngestTextResult> {
    const docType: RagDocType = input.docType ?? "markdown";
    const source = input.source?.trim() || `manual://${input.title.trim()}`;
    const contentHash = sha256(input.content);
    const extractRequested = normalizeExtractConfig(input.extract) !== null;

    const existing = await this.store.getRagDocumentBySource(source);
    const activeSpace = this.getActiveVectorSpace();
    const existingEmbeddingMeta =
      existing?.metadata &&
      typeof existing.metadata.embedding === "object" &&
      existing.metadata.embedding !== null
        ? (existing.metadata.embedding as Record<string, unknown>)
        : undefined;
    const sameVectorSpace =
      !existingEmbeddingMeta?.vectorSpace ||
      existingEmbeddingMeta.vectorSpace === activeSpace.key;
    const alreadyExtracted = Boolean(
      existing?.metadata &&
        typeof existing.metadata.extractedMetadata === "object" &&
        existing.metadata.extractedMetadata !== null &&
        (existing.metadata.extractedMetadata as Record<string, unknown>).enabled === true,
    );

    if (
      !input.force &&
      existing &&
      existing.contentHash === contentHash &&
      existing.chunkCount > 0 &&
      sameVectorSpace &&
      (!extractRequested || alreadyExtracted)
    ) {
      return {
        document: existing,
        skipped: true,
        chunkCount: existing.chunkCount,
      };
    }

    const baseMeta: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      title: input.title,
      source,
      docType,
    };

    const { chunks: rawChunks, extractedFields } = await this.chunkDocument(
      input.content,
      docType,
      baseMeta,
      input.chunkSize ?? 700,
      input.overlap ?? 100,
      input.extract,
    );

    let extractedMetadataSummary: IngestTextResult["extractedMetadata"];
    if (extractedFields.length > 0) {
      let documentTitle: string | undefined;
      let chunksWithSummary = 0;
      let chunksWithKeywords = 0;
      let chunksWithQuestions = 0;

      for (const chunk of rawChunks) {
        const meta = chunk.metadata;
        if (!documentTitle && typeof meta.documentTitle === "string" && meta.documentTitle.trim()) {
          documentTitle = meta.documentTitle.trim();
        }
        if (typeof meta.sectionSummary === "string" && meta.sectionSummary.trim()) {
          chunksWithSummary += 1;
        }
        if (typeof meta.excerptKeywords === "string" && meta.excerptKeywords.trim()) {
          chunksWithKeywords += 1;
        }
        if (
          typeof meta.questionsThisExcerptCanAnswer === "string" &&
          meta.questionsThisExcerptCanAnswer.trim()
        ) {
          chunksWithQuestions += 1;
        }
      }

      extractedMetadataSummary = {
        enabled: true,
        fields: extractedFields,
        ...(documentTitle ? { documentTitle } : {}),
        chunksWithSummary,
        chunksWithKeywords,
        chunksWithQuestions,
      };
      baseMeta.extractedMetadata = extractedMetadataSummary;
    }

    // Compute embeddings BEFORE mutating rag_documents or deleting old vectors
    // so an embedding failure leaves existing data intact and retries unblocked.
    const embedded = await this.embedPassages(rawChunks.map((c) => c.text));
    const dim = embedded.dimensions || this.graphDimension;
    this.graphDimension = dim;
    const indexName = this.getIndexName();
    await this.ensureVectorIndex(dim);

    const ingestVersion = crypto.randomUUID();
    const embeddingMeta = {
      provider: embedded.provider,
      model: embedded.model,
      dimensions: dim,
      vectorSpace: embedded.vectorSpace,
      indexName,
      ingestVersion,
    };
    baseMeta.embedding = embeddingMeta;

    let document: RagDocument;

    if (existing?.id) {
      // Versioned update: stage new vectors while old vectors remain live,
      // update catalog metadata, then delete ONLY superseded vector versions.
      const stagedIds = rawChunks.map((_, idx) => `${existing.id}:v:${ingestVersion}:chunk:${idx}`);
      if (rawChunks.length > 0) {
        await this.vectorStore.upsert({
          indexName,
          vectors: embedded.vectors,
          ids: stagedIds,
          metadata: rawChunks.map((chunk, idx) => ({
            ...chunk.metadata,
            // `@mastra/rag`'s rerank(), createVectorQueryTool(), and createGraphRAGTool() read `metadata.text`
            text: chunk.text,
            title: input.title,
            source,
            docType,
            chunkIndex: idx,
            documentId: existing.id,
            ingestVersion,
            embeddingProvider: embedded.provider,
            embeddingModel: embedded.model,
            embeddingDimensions: dim,
            vectorSpace: embedded.vectorSpace,
          })),
        });
      }

      try {
        document = await this.store.upsertRagDocument({
          source,
          title: input.title,
          docType,
          contentHash,
          metadata: baseMeta,
          chunkCount: rawChunks.length,
        });
      } catch (err) {
        if (stagedIds.length > 0) {
          await this.vectorStore.deleteVectors({ indexName, ids: stagedIds }).catch((cleanupErr) => {
            console.warn(
              `[Matrix RAG] Failed to roll back staged vectors after catalog error: ${
                cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
              }`,
            );
          });
        }
        throw err;
      }

      await this.vectorStore.deleteVectors({
        indexName,
        filter: { documentId: existing.id, ingestVersion: { $ne: ingestVersion } },
      });
    } else {
      // New document: create catalog entry to obtain UUID, upsert vectors,
      // and roll back the catalog entry if vector upsert fails so retries
      // are never blocked by contentHash deduplication.
      document = await this.store.upsertRagDocument({
        source,
        title: input.title,
        docType,
        contentHash,
        metadata: baseMeta,
        chunkCount: rawChunks.length,
      });

      if (rawChunks.length > 0) {
        try {
          await this.vectorStore.upsert({
            indexName,
            vectors: embedded.vectors,
            ids: rawChunks.map((_, idx) => `${document.id}:v:${ingestVersion}:chunk:${idx}`),
            metadata: rawChunks.map((chunk, idx) => ({
              ...chunk.metadata,
              text: chunk.text,
              title: input.title,
              source,
              docType,
              chunkIndex: idx,
              documentId: document.id,
              ingestVersion,
              embeddingProvider: embedded.provider,
              embeddingModel: embedded.model,
              embeddingDimensions: dim,
              vectorSpace: embedded.vectorSpace,
            })),
          });
        } catch (err) {
          await this.store.deleteRagDocument(document.id).catch((cleanupErr) => {
            console.warn(
              `[Matrix RAG] Failed to roll back catalog row after vector upsert error: ${
                cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
              }`,
            );
          });
          throw err;
        }
      }
    }

    this.invalidateGraph();

    return {
      document,
      skipped: false,
      chunkCount: rawChunks.length,
      ...(extractedMetadataSummary ? { extractedMetadata: extractedMetadataSummary } : {}),
    };
  }

  async ingestPath(input: IngestPathInput): Promise<IngestPathResult> {
    const absPath = resolve(input.targetPath);
    if (!existsSync(absPath)) {
      throw new Error(`Path does not exist: ${absPath}`);
    }
    assertPathInsideRoots(this.allowedRoots, absPath);

    const recursive = input.recursive ?? true;
    const maxFiles = Math.min(Math.max(input.maxFiles ?? 60, 1), 300);
    const fileList: string[] = [];

    const stat = statSync(absPath);
    if (stat.isFile()) {
      // A directly-targeted file bypasses the directory filters below, so it
      // needs its own sensitive-file gate before anything is read.
      if (isSensitiveIngestTarget(absPath)) {
        throw new Error(`Refusing to ingest sensitive file: ${absPath}`);
      }
      fileList.push(absPath);
    } else if (stat.isDirectory()) {
      const walk = (dir: string) => {
        if (fileList.length >= maxFiles) return;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (fileList.length >= maxFiles) return;
          if (entry.name.startsWith(".")) continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            if (recursive && !IGNORED_DIRS.has(entry.name)) {
              walk(full);
            }
          } else if (entry.isFile()) {
            const ext = extname(entry.name).toLowerCase();
            if (DEFAULT_ALLOWED_EXTENSIONS.has(ext)) {
              fileList.push(full);
            }
          }
        }
      };
      walk(absPath);
    }

    let indexedCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let totalChunks = 0;
    const files: IngestPathResult["files"] = [];

    for (const filePath of fileList) {
      const title = basename(filePath);
      try {
        if (isSensitiveIngestTarget(filePath)) {
          skippedCount += 1;
          files.push({ source: filePath, title, status: "skipped", error: "Sensitive file" });
          continue;
        }
        assertPathInsideRoots(this.allowedRoots, filePath);
        const fstat = statSync(filePath);
        if (fstat.size === 0 || fstat.size > MAX_FILE_BYTES) {
          skippedCount += 1;
          files.push({
            source: filePath,
            title,
            status: "skipped",
            error: fstat.size === 0 ? "Empty file" : `File exceeds ${MAX_FILE_BYTES} bytes`,
          });
          continue;
        }

        const content = readFileSync(filePath, "utf8");
        if (content.includes("\u0000")) {
          skippedCount += 1;
          files.push({ source: filePath, title, status: "skipped", error: "Binary content" });
          continue;
        }

        const docType = inferDocType(filePath);
        const res = await this.ingestText({
          title,
          content,
          source: filePath,
          docType,
          chunkSize: input.chunkSize,
          overlap: input.overlap,
          extract: input.extract,
          force: input.force,
          metadata: {
            extension: extname(filePath).toLowerCase(),
            bytes: fstat.size,
          },
        });

        totalChunks += res.chunkCount;
        if (res.skipped) {
          skippedCount += 1;
          files.push({
            source: filePath,
            title,
            status: "skipped",
            chunkCount: res.chunkCount,
          });
        } else {
          indexedCount += 1;
          files.push({
            source: filePath,
            title,
            status: "indexed",
            chunkCount: res.chunkCount,
          });
        }
      } catch (err) {
        failedCount += 1;
        files.push({
          source: filePath,
          title,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      targetPath: absPath,
      indexedCount,
      skippedCount,
      failedCount,
      totalChunks,
      files,
    };
  }

  // ---------------------------------------------------------------------------
  // @mastra/rag rerank() / rerankWithScorer()
  // ---------------------------------------------------------------------------

  async rerankResults(
    candidates: RagSearchResult[],
    query: string,
    options?: {
      topK?: number;
      weights?: RagRerankWeights;
      modelTier?: ModelTier;
    },
  ): Promise<RagSearchResult[]> {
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
      if (this.rerankScorerOverride) {
        reranked = await rerankWithScorer({
          results: queryResults,
          query,
          scorer: this.rerankScorerOverride,
          options: { topK, weights },
        });
      } else {
        const model = await this.resolveLanguageModel(this.rerankModelOverride, options?.modelTier);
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

  // ---------------------------------------------------------------------------
  // @mastra/rag GraphRAG (Semantic Graph + Random Walk with Restart)
  // ---------------------------------------------------------------------------

  async buildGraph(options?: {
    threshold?: number;
    maxNodes?: number;
    sourcePrefix?: string;
  }): Promise<RagGraphStats> {
    const threshold = options?.threshold ?? this.graphThreshold;

    await this.ensureVectorIndex(this.graphDimension);
    // Metadata-only query (no query vector): fetches every indexed chunk
    // instead of relying on an approximate HNSW nearest-neighbour probe.
    const hits = await this.vectorStore.query({
      indexName: this.getIndexName(),
      filter: { documentId: { $ne: null } },
      topK: options?.maxNodes ?? 1500,
      includeVector: true,
    });

    const chunks = hits
      .filter((hit) => {
        if (!hit.vector?.length) return false;
        if (!options?.sourcePrefix) return true;
        const src = String((hit.metadata as Record<string, unknown> | undefined)?.source ?? "");
        return src.startsWith(options.sourcePrefix);
      })
      .map((hit) => {
        const meta = (hit.metadata ?? {}) as Record<string, unknown>;
        return {
          chunkId: hit.id,
          documentId: String(meta.documentId ?? ""),
          source: String(meta.source ?? ""),
          title: String(meta.title ?? "Untitled"),
          docType: String(meta.docType ?? "text"),
          chunkIndex: Number(meta.chunkIndex ?? 0),
          content: String(meta.text ?? ""),
          metadata: meta,
          embedding: hit.vector!,
        };
      });

    const dimension = chunks[0]?.embedding.length || this.graphDimension;
    const graph = new GraphRAG(dimension, threshold);

    if (chunks.length > 0) {
      graph.createGraph(
        chunks.map((c) => ({
          text: c.content,
          metadata: {
            ...c.metadata,
            chunkId: c.chunkId,
            documentId: c.documentId,
            source: c.source,
            title: c.title,
            docType: c.docType,
            chunkIndex: c.chunkIndex,
          },
        })),
        chunks.map((c) => ({ vector: c.embedding })),
      );
    }

    this.graphRag = graph;
    this.graphDimension = dimension;
    this.graphThreshold = threshold;
    this.graphDirty = false;
    this.graphBuiltAt = new Date().toISOString();

    return this.getGraphStats();
  }

  getGraphStats(): RagGraphStats {
    const nodes = this.graphRag?.getNodes().length ?? 0;
    // GraphRAG stores bidirectional edges as two directed entries per pair
    const rawEdges = this.graphRag?.getEdges().length ?? 0;
    return {
      nodeCount: nodes,
      edgeCount: Math.floor(rawEdges / 2),
      dimension: this.graphDimension,
      threshold: this.graphThreshold,
      dirty: this.graphDirty,
      builtAt: this.graphBuiltAt,
    };
  }

  exportGraphSnapshot(): GraphRAGSnapshot | null {
    return this.graphRag ? this.graphRag.serialize() : null;
  }

  importGraphSnapshot(snapshot: GraphRAGSnapshot): RagGraphStats {
    this.graphRag = GraphRAG.deserialize(snapshot);
    this.graphDimension = snapshot.dimension;
    this.graphThreshold = snapshot.threshold;
    this.graphDirty = false;
    this.graphBuiltAt = new Date().toISOString();
    return this.getGraphStats();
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
    const requestedThreshold = options.threshold ?? this.graphThreshold;

    if (!this.graphRag || this.graphDirty || requestedThreshold !== this.graphThreshold) {
      await this.buildGraph({ threshold: requestedThreshold });
    }

    if (!this.graphRag || this.graphRag.getNodes().length === 0) {
      return [];
    }

    const queryVector = await this.embedQueryText(query);

    if (queryVector.length !== this.graphDimension) {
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
    const rankedNodes = this.graphRag.query({
      query: queryVector,
      topK: Math.min(candidateTopK, this.graphRag.getNodes().length),
      randomWalkSteps: options.randomWalkSteps ?? 100,
      restartProb: options.restartProb ?? 0.15,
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

  // ---------------------------------------------------------------------------
  // Unified Query API (Hybrid + GraphRAG + Rerank)
  // ---------------------------------------------------------------------------

  async query(options: RagQueryOptions): Promise<RagSearchResult[]> {
    const run = async (): Promise<RagSearchResult[]> => {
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

      const queryVector = await this.embedQueryText(options.query);
      await this.ensureVectorIndex(queryVector.length || this.graphDimension);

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

      const baseResults: RagSearchResult[] = useHybridFusion
        ? fuseVectorAndLexicalRRF(mappedHits, options.query, { minSimilarity }).slice(0, fetchTopK)
        : mappedHits.filter((item) => item.similarity >= minSimilarity).slice(0, fetchTopK);

      if (options.rerank && baseResults.length > 1) {
        return this.rerankResults(baseResults, options.query, {
          topK,
          weights: options.rerankWeights,
          modelTier: options.modelTier,
        });
      }

      return baseResults.slice(0, topK);
    };

    return run();
  }

  // ---------------------------------------------------------------------------
  // @mastra/rag Official Agent Tools: createVectorQueryTool & createGraphRAGTool
  // ---------------------------------------------------------------------------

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

    return createVectorQueryTool({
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
    });
  }

  createGraphRAGTool(options?: CreateRagGraphToolOptions) {
    if (!this.mastraEmbedder) {
      throw new Error(
        "MatrixRagEngine.createGraphRAGTool() requires an EmbeddingProvider or mastraEmbedder.",
      );
    }

    return createGraphRAGTool({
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
        dimension: options?.dimension ?? this.graphDimension,
        randomWalkSteps: options?.randomWalkSteps ?? 100,
        restartProb: options?.restartProb ?? 0.15,
        threshold: options?.threshold ?? this.graphThreshold,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Document Management
  // ---------------------------------------------------------------------------

  async listDocuments(limit = 100): Promise<RagDocument[]> {
    return this.store.listRagDocuments(limit);
  }

  async deleteDocument(idOrSource: string): Promise<boolean> {
    const existingBySource = await this.store.getRagDocumentBySource?.(idOrSource).catch(() => null);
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
    let probe;
    try {
      probe = await this.embedder.embed("probe", { input: "passage", allowFallback });
    } catch (err) {
      throw new Error(
        `Refusing to reindex: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if ((info.endpoint || info.mode === "neural") && probe.provider === "local-fallback") {
      throw new Error(
        `Refusing to reindex: neural embedding endpoint (${info.model}) is unreachable and fell back to local-fallback.`,
      );
    }

    const indexName = this.getIndexName();
    const indexStats = await this.vectorStore
      .describeIndex({ indexName })
      .catch(() => ({ dimension: probe.vector.length, count: 0 }));
    const count = indexStats.count ?? 0;
    if (count === 0) {
      this.invalidateGraph();
      return { provider: probe.provider, model: probe.model, ragChunksUpdated: 0 };
    }

    const dim = indexStats.dimension || probe.vector.length || EMBEDDING_DIM;
    // Metadata-only query (no query vector): fetches every indexed chunk
    // instead of relying on an approximate HNSW nearest-neighbour probe.
    const existing = await this.vectorStore.query({
      indexName,
      filter: { documentId: { $ne: null } },
      topK: Math.min(Math.max(count, 1), 10_000),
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
