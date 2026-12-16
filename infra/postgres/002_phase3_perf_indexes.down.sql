-- ============================================================================
-- Rollback for 002_phase3_perf_indexes.sql
-- Safely drops Phase 3 performance indexes without affecting any table data.
-- ============================================================================

DROP INDEX IF EXISTS idx_rag_documents_updated_at;
DROP INDEX IF EXISTS idx_messages_pending_turns;
DROP INDEX IF EXISTS idx_messages_session_client_request;
DROP INDEX IF EXISTS idx_messages_session_created_id;
DROP INDEX IF EXISTS idx_sessions_mode_updated;
