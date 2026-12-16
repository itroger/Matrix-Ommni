-- ============================================================================
-- Rollback for 003_message_client_request_id_unique.sql
-- Restores the non-unique Phase 3 lookup index without changing table data.
-- ============================================================================

BEGIN;

DROP INDEX IF EXISTS idx_messages_session_client_request;
CREATE INDEX IF NOT EXISTS idx_messages_session_client_request
    ON messages (session_id, (metadata->>'clientRequestId'))
    WHERE role = 'user' AND metadata ? 'clientRequestId';

COMMIT;
