-- ============================================================================
-- Matrix Agent Migration 003: Database-level request idempotency
--
-- Upgrades the non-unique `idx_messages_session_client_request` lookup index
-- from migration 002 to a UNIQUE partial index. Concurrent requests carrying
-- the same clientRequestId for a session can no longer persist duplicate user
-- rows even across multiple server processes.
--
-- The migration is transactional: any duplicate-data check failure or index
-- creation failure rolls back atomically, leaving the Phase 3 lookup index in
-- place instead of dropping it and aborting halfway.
--
-- Rollback: Run `infra/postgres/003_message_client_request_id_unique.down.sql`.
-- ============================================================================

BEGIN;

-- Fail fast with an actionable message if existing rows already violate the
-- idempotency invariant. Operators must resolve duplicates before retrying.
DO $$
DECLARE
    duplicate_group_count bigint;
    sample_rows text;
BEGIN
    SELECT count(*)
      INTO duplicate_group_count
      FROM (
          SELECT session_id, metadata->>'clientRequestId'
            FROM messages
           WHERE role = 'user'
             AND metadata ? 'clientRequestId'
             AND metadata->>'clientRequestId' IS NOT NULL
           GROUP BY session_id, metadata->>'clientRequestId'
          HAVING count(*) > 1
      ) all_duplicates;

    SELECT string_agg(
               format('(session_id=%s, clientRequestId=%s, rows=%s)',
                      session_id,
                      client_request_id,
                      row_count),
               ', '
           )
      INTO sample_rows
      FROM (
          SELECT session_id,
                 metadata->>'clientRequestId' AS client_request_id,
                 count(*) AS row_count
            FROM messages
           WHERE role = 'user'
             AND metadata ? 'clientRequestId'
             AND metadata->>'clientRequestId' IS NOT NULL
           GROUP BY session_id, metadata->>'clientRequestId'
          HAVING count(*) > 1
          ORDER BY count(*) DESC, session_id
          LIMIT 5
      ) samples;

    IF duplicate_group_count > 0 THEN
        RAISE EXCEPTION
            'Migration 003 aborted: % duplicate (session_id, clientRequestId) group(s) exist; resolve them before creating the unique index. Samples: %',
            duplicate_group_count,
            sample_rows;
    END IF;
END
$$;

DROP INDEX IF EXISTS idx_messages_session_client_request;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_session_client_request
    ON messages (session_id, (metadata->>'clientRequestId'))
    WHERE role = 'user' AND metadata ? 'clientRequestId';

COMMIT;
