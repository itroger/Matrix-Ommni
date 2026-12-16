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
import { EMBEDDING_DIM } from "@matrix-agent/core-infra";

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    na += av * av;
    nb += bv * bv;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

function matchesVectorFilter(
  metadata: Record<string, unknown>,
  filter?: Record<string, unknown>,
): boolean {
  if (!filter) return true;
  for (const [key, expected] of Object.entries(filter)) {
    if (key === "sourcePrefix" && typeof expected === "string") {
      if (!String(metadata.source ?? "").startsWith(expected)) return false;
      continue;
    }
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      const ops = expected as Record<string, unknown>;
      if ("$ne" in ops) {
        const target = ops.$ne;
        if (target === null || target === undefined) {
          if (metadata[key] === null || metadata[key] === undefined) return false;
        } else if (metadata[key] === target) {
          return false;
        }
        continue;
      }
      if ("$eq" in ops) {
        if (metadata[key] !== ops.$eq) return false;
        continue;
      }
      if ("$exists" in ops) {
        if ((key in metadata) !== Boolean(ops.$exists)) return false;
        continue;
      }
    }
    if (expected !== undefined && metadata[key] !== expected) {
      return false;
    }
  }
  return true;
}

interface StoredVectorItem {
  id: string;
  vector: number[];
  metadata: Record<string, unknown>;
}

/**
 * Test-only in-memory `MastraVector` double for offline unit tests.
 * Production always uses `@mastra/pg` `MatrixPgVector`.
 */
export class InMemoryRagVectorStore extends MastraVector<VectorFilter> {
  private readonly indexes = new Map<string, Map<string, StoredVectorItem>>();
  private readonly dimensions = new Map<string, number>();
  private defaultDimension: number;

  constructor(dimension = EMBEDDING_DIM) {
    super({ id: "matrix-rag-inmemory-vector-test" });
    this.defaultDimension = dimension;
  }

  private getBucket(indexName: string): Map<string, StoredVectorItem> {
    let bucket = this.indexes.get(indexName);
    if (!bucket) {
      bucket = new Map();
      this.indexes.set(indexName, bucket);
    }
    return bucket;
  }

  override async createIndex(params: CreateIndexParams): Promise<void> {
    this.getBucket(params.indexName);
    if (params.dimension > 0) {
      this.dimensions.set(params.indexName, params.dimension);
    }
  }

  override async listIndexes(): Promise<string[]> {
    return Array.from(this.indexes.keys());
  }

  override async describeIndex(params: DescribeIndexParams): Promise<IndexStats> {
    const bucket = this.indexes.get(params.indexName);
    return {
      dimension: this.dimensions.get(params.indexName) ?? this.defaultDimension,
      count: bucket?.size ?? 0,
      metric: "cosine",
    };
  }

  override async deleteIndex(params: DeleteIndexParams): Promise<void> {
    this.indexes.delete(params.indexName);
    this.dimensions.delete(params.indexName);
  }

  override async upsert(params: UpsertVectorParams): Promise<string[]> {
    const bucket = this.getBucket(params.indexName);
    const ids: string[] = [];
    for (let i = 0; i < params.vectors.length; i++) {
      const id = params.ids?.[i] ?? `${params.indexName}-${i}-${Date.now()}`;
      const vector = params.vectors[i] ?? [];
      const metadata = (params.metadata?.[i] ?? {}) as Record<string, unknown>;
      bucket.set(id, { id, vector, metadata });
      ids.push(id);
    }
    return ids;
  }

  override async query(params: QueryVectorParams<VectorFilter>): Promise<QueryResult[]> {
    const bucket = this.indexes.get(params.indexName);
    if (!bucket) return [];
    const filterObj =
      params.filter && typeof params.filter === "object" && !Array.isArray(params.filter)
        ? (params.filter as Record<string, unknown>)
        : undefined;
    const minScore = (params as { minScore?: number }).minScore ?? 0;
    const topK = params.topK ?? 10;

    return Array.from(bucket.values())
      .filter((entry) => matchesVectorFilter(entry.metadata, filterObj))
      .map((entry) => ({
        id: entry.id,
        score: Number(
          Math.max(0, cosineSimilarity(params.queryVector ?? [], entry.vector)).toFixed(4),
        ),
        metadata: entry.metadata,
        ...(params.includeVector ? { vector: entry.vector } : {}),
      }))
      .filter((hit) => hit.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  override async updateVector(params: UpdateVectorParams<VectorFilter>): Promise<void> {
    const bucket = this.indexes.get(params.indexName);
    const id = "id" in params ? params.id : undefined;
    if (!bucket || !id) return;
    const existing = bucket.get(id);
    if (!existing) return;
    bucket.set(id, {
      id,
      vector: params.update?.vector ?? existing.vector,
      metadata: params.update?.metadata
        ? { ...existing.metadata, ...params.update.metadata }
        : existing.metadata,
    });
  }

  override async deleteVector(params: DeleteVectorParams): Promise<void> {
    this.indexes.get(params.indexName)?.delete(params.id);
  }

  override async deleteVectors(params: DeleteVectorsParams<VectorFilter>): Promise<void> {
    const bucket = this.indexes.get(params.indexName);
    if (!bucket) return;
    if (params.ids?.length) {
      for (const id of params.ids) bucket.delete(id);
    }
    const filterObj =
      params.filter && typeof params.filter === "object" && !Array.isArray(params.filter)
        ? (params.filter as Record<string, unknown>)
        : undefined;
    if (filterObj) {
      for (const [id, entry] of Array.from(bucket.entries())) {
        if (matchesVectorFilter(entry.metadata, filterObj)) {
          bucket.delete(id);
        }
      }
    }
  }
}
