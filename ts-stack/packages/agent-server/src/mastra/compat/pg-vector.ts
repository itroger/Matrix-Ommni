import { PgVector } from "@mastra/pg";
import type { CoreConfig } from "@matrix-agent/core-infra";

/**
 * Minimal `PgVector` subclass that automatically selects `halfvec` when
 * `dimension > 2000`.
 *
 * Verified against `@mastra/pg@1.40.0`, `@mastra/core@1.89.0`, and
 * `@mastra/memory@1.43.0`:
 * - While `PgVector.createIndex()` natively accepts `vectorType: "halfvec"`,
 *   its default is `"vector"` and `@mastra/core` / `@mastra/memory` internal
 *   semantic-recall and observation index creation calls `vector.createIndex()`
 *   without passing `vectorType`.
 * - PostgreSQL pgvector caps HNSW/IVFFlat indexes on `vector` columns at 2,000
 *   dimensions, whereas `halfvec` supports up to 4,000 dimensions (required for
 *   local EmbeddingGemma-2's 2,304-dim embeddings).
 * - Re-audit on Mastra upgrade (AGENTS.md Rule 16).
 */
export class MatrixPgVector extends PgVector {
  override async createIndex(params: Parameters<PgVector["createIndex"]>[0]): Promise<void> {
    const vectorType = params.vectorType ?? (params.dimension > 2000 ? "halfvec" : "vector");
    return super.createIndex({
      ...params,
      vectorType,
    });
  }
}

/** Creates the shared `@mastra/pg` vector adapter owned by a Matrix runtime. */
export function createMatrixPgVector(config: Pick<CoreConfig, "DATABASE_URL">): MatrixPgVector {
  return new MatrixPgVector({
    id: "matrix-mastra-vector",
    connectionString: config.DATABASE_URL,
    pgPoolOptions: {
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    },
  });
}
