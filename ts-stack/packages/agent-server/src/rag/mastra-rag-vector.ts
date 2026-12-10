import {
  MastraVector,
  type CreateIndexParams,
  type DeleteIndexParams,
  type DeleteVectorParams,
  type DeleteVectorsParams,
  type DescribeIndexParams,
  type IndexStats,
  type QueryResult,
  type QueryVectorParams,
  type UpdateVectorParams,
  type UpsertVectorParams,
  type VectorFilter,
} from "@mastra/core/vector";
import { EMBEDDING_DIM, type PgVectorStore } from "@matrix-agent/core-infra";

export const MATRIX_RAG_INDEX_NAME = "rag_chunks";

/**
 * `@mastra/core/vector` `MastraVector` adapter backed by Matrix's `PgVectorStore`
 * (`rag_chunks` + `rag_documents` with `halfvec(2304)` HNSW cosine index).
 *
 * Enables `@mastra/rag`'s `createVectorQueryTool` and `createGraphRAGTool` to
 * query the exact same PostgreSQL RAG corpus without duplicating tables or
 * breaking 2,304-dim EmbeddingGemma-2 `halfvec` indexing.
 */
export class MatrixRagVectorStore extends MastraVector<VectorFilter> {
  private readonly store: PgVectorStore;
  private readonly dimension: number;

  constructor(store: PgVectorStore, options?: { id?: string; dimension?: number }) {
    super({ id: options?.id ?? "matrix-rag-pgvector" });
    this.store = store;
    this.dimension = options?.dimension ?? EMBEDDING_DIM;
  }

  override async query(
    params: QueryVectorParams<VectorFilter>,
  ): Promise<QueryResult[]> {
    const queryVector = params.queryVector;
    if (!queryVector?.length) return [];

    const filterObj =
      params.filter && typeof params.filter === "object" && !Array.isArray(params.filter)
        ? (params.filter as Record<string, unknown>)
        : undefined;

    const sourcePrefix =
      typeof filterObj?.sourcePrefix === "string" ? filterObj.sourcePrefix : undefined;

    let cleanFilter: Record<string, unknown> | undefined;
    if (filterObj) {
      const rest: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(filterObj)) {
        if (k === "sourcePrefix") continue;
        rest[k] = v;
      }
      if (Object.keys(rest).length > 0) {
        cleanFilter = rest;
      }
    }

    const minScore = (params as { minScore?: number }).minScore ?? 0;

    const rows = await this.store.queryRagChunksByVector({
      queryVector,
      topK: params.topK ?? 10,
      minSimilarity: minScore,
      sourcePrefix,
      filter: cleanFilter,
      includeVector: params.includeVector ?? false,
    });

    return rows.map((row) => ({
      id: row.chunkId,
      score: row.similarity,
      metadata: {
        ...row.metadata,
        // `@mastra/rag`'s rerank() and createGraphRAGTool read `metadata.text`
        text: row.content,
        content: row.content,
        title: row.title,
        source: row.source,
        docType: row.docType,
        chunkIndex: row.chunkIndex,
        documentId: row.documentId,
      },
      ...(params.includeVector && row.embedding ? { vector: row.embedding } : {}),
    }));
  }

  override async listIndexes(): Promise<string[]> {
    return [MATRIX_RAG_INDEX_NAME];
  }

  override async describeIndex(_params: DescribeIndexParams): Promise<IndexStats> {
    const stats = await this.store.getRagStats();
    return {
      dimension: this.dimension,
      count: stats.chunkCount,
      metric: "cosine",
    };
  }

  override async createIndex(_params: CreateIndexParams): Promise<void> {
    await this.store.ensureRagSchema();
  }

  override async deleteIndex(_params: DeleteIndexParams): Promise<void> {
    throw new Error("MatrixRagVectorStore does not support dropping the shared rag_chunks table.");
  }

  override async upsert(_params: UpsertVectorParams): Promise<string[]> {
    throw new Error(
      "Use MatrixRagEngine.ingestText() or ingestPath() to upsert chunked documents into rag_chunks.",
    );
  }

  override async updateVector(_params: UpdateVectorParams<VectorFilter>): Promise<void> {
    throw new Error(
      "Use MatrixRagEngine.ingestText() to update documents in rag_chunks.",
    );
  }

  override async deleteVector(params: DeleteVectorParams): Promise<void> {
    await this.store.deleteRagDocument(params.id);
  }

  override async deleteVectors(params: DeleteVectorsParams<VectorFilter>): Promise<void> {
    if (params.ids?.length) {
      for (const id of params.ids) {
        await this.store.deleteRagDocument(id);
      }
    }
  }
}
