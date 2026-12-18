import { PgVector } from "@mastra/pg";
import type { CoreConfig } from "@matrix-agent/core-infra";

/**
 * Minimal `PgVector` subclass that automatically selects `halfvec` when
 * `dimension > 2000`.
 *
 * Maintenance note (verified against `@mastra/pg@1.41.0`, `@mastra/core@1.90.0`,
 * and `@mastra/memory@1.45.0`):
 * - Native gap: `PgVector.createIndex()` accepts `vectorType` but defaults to
 *   `"vector"`; `VectorIndexConfig` has no vectorType field, and semantic recall and observational memory omit it.
 *   Knowledge already passes the native precision choice.
 * - Matrix scenario: local EmbeddingGemma-2 emits 2304-dim vectors; pgvector
 *   vector HNSW indexes cap at 2000 dimensions while halfvec supports 4000.
 *   Auto-selection preserves existing indexes without migrating user data.
 * - Delete when native PgVector auto-selects halfvec for > 2000 dimensions or
 *   Mastra exposes a public config that forwards vectorType to internal calls.
 * - Regression tests: tests/mastra-memory.test.ts, tests/rag-comparison.test.ts,
 *   tests/mastra-upgrade-compat.test.ts.
 */
export class MatrixPgVector extends PgVector {
  override async createIndex(params: Parameters<PgVector["createIndex"]>[0]): Promise<void> {
    // Knowledge rejects >4000 before storage. Preserve existing unindexed writes
    // and let PgVector validate explicit types and index options.
    const vectorType =
      params.vectorType ??
      (params.dimension > 4000
        ? "halfvec"
        : this.knowledgeIndexOptions(params.dimension).vectorType);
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
