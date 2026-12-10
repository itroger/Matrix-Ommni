import { createHash, randomUUID } from "node:crypto";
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
 * Full read/write `@mastra/core/vector` `MastraVector` adapter backed by Matrix's
 * `PgVectorStore` (`rag_chunks` + `rag_documents` with `halfvec(2304)` HNSW cosine index).
 *
 * Enables `@mastra/rag`'s `createVectorQueryTool`, `createGraphRAGTool`, and standard
 * `MastraVector` CRUD (`upsert`, `updateVector`, `deleteVector`, `deleteVectors`,
 * `deleteIndex`) to operate directly against the shared PostgreSQL RAG corpus without
 * duplicating tables or breaking 2,304-dim EmbeddingGemma-2 `halfvec` indexing.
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
    await this.store.clearRagCorpus();
  }

  override async upsert(params: UpsertVectorParams): Promise<string[]> {
    const { vectors, metadata = [], ids = [] } = params;
    if (!vectors.length) return [];

    // Group incoming vectors by `metadata.source` (defaulting to a synthetic vector-upsert source)
    // so they persist cleanly into `rag_documents` + `rag_chunks`.
    const groups = new Map<
      string,
      {
        title: string;
        docType: string;
        chunks: Array<{ id: string; content: string; metadata: Record<string, unknown> }>;
      }
    >();
    const assignedIds: string[] = [];

    for (let i = 0; i < vectors.length; i++) {
      const meta = (metadata[i] ?? {}) as Record<string, unknown>;
      const id = ids[i] ?? randomUUID();
      assignedIds.push(id);
      const source =
        typeof meta.source === "string" && meta.source.trim()
          ? meta.source.trim()
          : `vector://${params.indexName || MATRIX_RAG_INDEX_NAME}/${id}`;
      const title =
        typeof meta.title === "string" && meta.title.trim() ? meta.title.trim() : source;
      const docType =
        typeof meta.docType === "string" && meta.docType.trim() ? meta.docType.trim() : "vector";
      const content =
        typeof meta.text === "string"
          ? meta.text
          : typeof meta.content === "string"
            ? meta.content
            : "";

      let group = groups.get(source);
      if (!group) {
        group = { title, docType, chunks: [] };
        groups.set(source, group);
      }
      group.chunks.push({ id, content, metadata: { ...meta, vectorId: id } });
    }

    for (const [source, group] of groups.entries()) {
      const joined = group.chunks.map((c) => c.content).join("\n");
      const contentHash = createHash("sha256").update(joined || source).digest("hex");
      await this.store.upsertRagDocument({
        source,
        title: group.title,
        docType: group.docType,
        contentHash,
        chunks: group.chunks.map((c, idx) => ({
          chunkIndex: idx,
          content: c.content,
          metadata: c.metadata,
        })),
      });
    }

    return assignedIds;
  }

  override async updateVector(params: UpdateVectorParams<VectorFilter>): Promise<void> {
    const id = "id" in params ? params.id : undefined;
    if (!id) {
      throw new Error("MatrixRagVectorStore.updateVector() requires an explicit vector id.");
    }
    await this.store.updateRagChunk(id, {
      vector: params.update?.vector,
      metadata: params.update?.metadata,
    });
  }

  override async deleteVector(params: DeleteVectorParams): Promise<void> {
    const deletedChunk = await this.store.deleteRagChunk?.(params.id).catch(() => false);
    if (!deletedChunk) {
      await this.store.deleteRagDocument(params.id);
    }
  }

  override async deleteVectors(params: DeleteVectorsParams<VectorFilter>): Promise<void> {
    if (params.ids?.length) {
      for (const id of params.ids) {
        await this.deleteVector({ indexName: params.indexName, id });
      }
    }
  }
}
