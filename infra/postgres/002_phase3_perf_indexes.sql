-- ============================================================================
-- Matrix Agent Phase 3 Performance Indexes (Matrix Business Tables ONLY)
--
-- Scope: Strictly touches Matrix `core-infra` tables (`sessions`, `messages`,
-- `rag_documents`). Never modifies Mastra `@mastra/pg` internal tables.
--
-- Rollback: Run `infra/postgres/002_phase3_perf_indexes.down.sql`.
-- ============================================================================

-- 1. Mode-filtered session listing: `WHERE mode = $1 ORDER BY updated_at DESC LIMIT $2`
CREATE INDEX IF NOT EXISTS idx_sessions_mode_updated
    ON sessions (mode, updated_at DESC);

-- 2. Keyset / cursor pagination for long sessions:
--    `WHERE session_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`
CREATE INDEX IF NOT EXISTS idx_messages_session_created_id
    ON messages (session_id, created_at DESC, id DESC);

-- 3. Unique partial expression index enforcing database-level request
--    idempotency (`findMessageByClientRequestId` + concurrent insert safety):
--    `WHERE session_id = $1 AND role = 'user' AND metadata->>'clientRequestId' = $2`
DROP INDEX IF EXISTS idx_messages_session_client_request;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_client_request
    ON messages (session_id, (metadata->>'clientRequestId'))
    WHERE role = 'user' AND metadata ? 'clientRequestId';

-- 4. Tiny partial index for startup crash recovery (`listPendingTurnMessages`):
--    `WHERE role = 'user' AND metadata->>'turnState' IN ('queued', 'running') ORDER BY created_at ASC, id ASC`
CREATE INDEX IF NOT EXISTS idx_messages_pending_turns
    ON messages (created_at ASC, id ASC)
    WHERE role = 'user' AND (metadata->>'turnState') IN ('queued', 'running');

-- 5. RAG catalog listing ordered by recency (`listRagDocuments`):
--    `ORDER BY updated_at DESC LIMIT $1`
CREATE INDEX IF NOT EXISTS idx_rag_documents_updated_at
    ON rag_documents (updated_at DESC);
