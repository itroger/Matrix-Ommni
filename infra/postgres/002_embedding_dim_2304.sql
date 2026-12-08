-- ============================================================================
-- Migration 002: widen embedding columns from vector(1536) to vector(2304)
--
-- Required when switching the embedding model to mlx-community/embeddinggemma-2
-- (native 2304-dim output). pgvector cannot ALTER a column's typmod in place,
-- so the embedding columns (and their HNSW indexes) are dropped and recreated.
--
-- NOTE: pgvector HNSW indexes support at most 2000 dimensions, so the indexes
-- below use the halfvec (half-precision) cast expression supported by
-- pgvector >= 0.7: `hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)`.
-- Queries must cast the comparison vector to halfvec(2304) to hit the index.
--
-- AFTER running this file, rebuild all vectors with the active EmbeddingProvider:
--   POST /api/v1/rag/reindex
-- ============================================================================

-- 1. memory_entries
DROP INDEX IF EXISTS idx_memory_entries_embedding_hnsw;
ALTER TABLE memory_entries DROP COLUMN IF EXISTS embedding;
ALTER TABLE memory_entries ADD COLUMN IF NOT EXISTS embedding vector(2304);
CREATE INDEX IF NOT EXISTS idx_memory_entries_embedding_hnsw
    ON memory_entries USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- 2. rag_chunks
-- The embedding column is re-created nullable: existing rows keep their content
-- (embedding is backfilled by POST /api/v1/rag/reindex), and the NOT NULL
-- constraint cannot be restored until every row has a fresh vector.
DROP INDEX IF EXISTS idx_rag_chunks_embedding_hnsw;
ALTER TABLE rag_chunks DROP COLUMN IF EXISTS embedding;
ALTER TABLE rag_chunks ADD COLUMN IF NOT EXISTS embedding vector(2304);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_hnsw
    ON rag_chunks USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);
