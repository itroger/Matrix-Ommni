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

-- Idempotent widening: only drop and recreate an embedding column if its
-- current type is not already vector(2304), so re-running this migration on
-- an already-migrated or freshly initialized (001_init.sql) database is a
-- safe no-op that preserves existing vectors and constraints.
DO $$
DECLARE
    col_type TEXT;
BEGIN
    -- 1. memory_entries.embedding
    SELECT format_type(a.atttypid, a.atttypmod)
      INTO col_type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname = 'memory_entries'
       AND a.attname = 'embedding'
       AND NOT a.attisdropped;

    IF col_type IS DISTINCT FROM 'vector(2304)' THEN
        DROP INDEX IF EXISTS idx_memory_entries_embedding_hnsw;
        ALTER TABLE memory_entries DROP COLUMN IF EXISTS embedding;
        ALTER TABLE memory_entries ADD COLUMN embedding vector(2304);
    END IF;

    -- 2. rag_chunks.embedding
    -- When widening an older vector(1536) column, it is recreated nullable so
    -- existing rows keep their content until POST /api/v1/rag/reindex backfills
    -- fresh 2304-dim vectors (fresh installs from 001_init.sql already have
    -- vector(2304) NOT NULL and skip this branch).
    SELECT format_type(a.atttypid, a.atttypmod)
      INTO col_type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = current_schema()
       AND c.relname = 'rag_chunks'
       AND a.attname = 'embedding'
       AND NOT a.attisdropped;

    IF col_type IS DISTINCT FROM 'vector(2304)' THEN
        DROP INDEX IF EXISTS idx_rag_chunks_embedding_hnsw;
        ALTER TABLE rag_chunks DROP COLUMN IF EXISTS embedding;
        ALTER TABLE rag_chunks ADD COLUMN embedding vector(2304);
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_memory_entries_embedding_hnsw
    ON memory_entries USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);

CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_hnsw
    ON rag_chunks USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);
