-- ============================================================================
-- Migration 003: drop legacy hand-rolled Mastra-domain tables
--
-- Long-term memory (memory_entries) and eval runs (eval_runs) are now owned
-- exclusively by `@mastra/pg` `PostgresStore` via `MatrixMemoryEngine`
-- (ts-stack/packages/agent-server/src/memory/mastra-memory.ts). This migration
-- removes the superseded duplicate tables so a single storage track remains.
--
-- Safe to re-run; safe to skip on fresh installs (001_init.sql no longer
-- creates these tables).
-- ============================================================================

DROP TABLE IF EXISTS memory_entries;
DROP TABLE IF EXISTS eval_runs;
