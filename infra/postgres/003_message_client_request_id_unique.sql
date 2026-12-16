-- ============================================================================
-- Matrix Agent Migration 003: Database-level request idempotency
--
-- Upgrades the non-unique `idx_messages_session_client_request` lookup index
-- from migration 002 to a UNIQUE partial index. Concurrent requests carrying
-- the same clientRequestId for a session can no longer persist duplicate user
-- rows even across multiple server processes.
--
-- Rollback: Run `infra/postgres/003_message_client_request_id_unique.down.sql`.
-- ============================================================================

DROP INDEX IF EXISTS idx_messages_session_client_request;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_client_request
    ON messages (session_id, (metadata->>'clientRequestId'))
    WHERE role = 'user' AND metadata ? 'clientRequestId';
