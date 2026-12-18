-- ============================================================================
-- Matrix Agent PostgreSQL 19 + pgvector extension bootstrap
--
-- Matrix business tables (`sessions`, `messages`, `approval_requests`,
-- `rag_documents`, `push_devices`) are defined ONLY by the Drizzle schema in
-- `ts-stack/packages/core-infra/src/db/schema.ts` and the versioned migrations
-- in `ts-stack/packages/core-infra/drizzle/`.
--
-- Apply business migrations with:
--   bun run --cwd ts-stack/packages/core-infra db:migrate
--
-- Mastra-owned tables are created and managed by `@mastra/pg` and are never
-- defined here.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "vector";
