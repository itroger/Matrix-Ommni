-- Matrix Agent business tables (Drizzle schema: src/db/schema.ts).
-- This baseline is idempotent so existing installations created by the legacy
-- hand-written SQL upgrade in place without data loss, while fresh databases
-- are initialized completely from this versioned migration.
-- It intentionally does not create or alter any Mastra-managed tables.

CREATE TABLE IF NOT EXISTS "sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"mode" text DEFAULT 'chat' NOT NULL,
	"title" text DEFAULT 'New Session' NOT NULL,
	"workspace_path" text,
	"mastra_thread_id" text,
	"opencode_session_id" text,
	"model_tier" text DEFAULT 'local' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sessions_mode_check" CHECK ("sessions"."mode" IN ('chat', 'code')),
	CONSTRAINT "sessions_model_tier_check" CHECK ("sessions"."model_tier" IN ('local', 'cloud-fast'))
);
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "mode" text DEFAULT 'chat' NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "title" text DEFAULT 'New Session' NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "workspace_path" text;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "mastra_thread_id" text;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "opencode_session_id" text;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "model_tier" text DEFAULT 'local' NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"role" text NOT NULL,
	"mode" text NOT NULL,
	"platform" text,
	"content" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_role_check" CHECK ("messages"."role" IN ('system', 'user', 'assistant', 'tool')),
	CONSTRAINT "messages_mode_check" CHECK ("messages"."mode" IN ('chat', 'code')),
	CONSTRAINT "messages_platform_check" CHECK ("messages"."platform" IN ('cli', 'web', 'macos', 'ios'))
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "platform" text;
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "approval_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"engine" text NOT NULL,
	"tool_name" text NOT NULL,
	"risk_level" text NOT NULL,
	"summary" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"decided_by_platform" text,
	"reason" text,
	"expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "approval_requests_engine_check" CHECK ("approval_requests"."engine" IN ('mastra', 'opencode')),
	CONSTRAINT "approval_requests_risk_level_check" CHECK ("approval_requests"."risk_level" IN ('low', 'medium', 'high', 'critical')),
	CONSTRAINT "approval_requests_status_check" CHECK ("approval_requests"."status" IN ('pending', 'approved', 'denied', 'expired')),
	CONSTRAINT "approval_requests_decided_by_platform_check" CHECK ("approval_requests"."decided_by_platform" IN ('cli', 'web', 'macos', 'ios'))
);
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "payload" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "status" text DEFAULT 'pending' NOT NULL;
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "decided_by_platform" text;
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "reason" text;
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "approval_requests" ADD COLUMN IF NOT EXISTS "decided_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rag_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"title" text NOT NULL,
	"doc_type" text DEFAULT 'text' NOT NULL,
	"content_hash" text NOT NULL,
	"chunk_count" integer DEFAULT 0 NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rag_documents_source_unique" UNIQUE("source")
);
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD COLUMN IF NOT EXISTS "doc_type" text DEFAULT 'text' NOT NULL;
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD COLUMN IF NOT EXISTS "chunk_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD COLUMN IF NOT EXISTS "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD COLUMN IF NOT EXISTS "created_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
ALTER TABLE "rag_documents" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_devices" (
	"platform" text NOT NULL,
	"device_token" text NOT NULL,
	"live_activity_token" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_devices_platform_device_token_pk" PRIMARY KEY("platform","device_token"),
	CONSTRAINT "push_devices_platform_check" CHECK ("push_devices"."platform" IN ('cli', 'web', 'macos', 'ios'))
);
--> statement-breakpoint
ALTER TABLE "push_devices" ADD COLUMN IF NOT EXISTS "live_activity_token" text;
--> statement-breakpoint
ALTER TABLE "push_devices" ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.sessions'::regclass AND conname = 'sessions_mode_check') THEN
    ALTER TABLE "sessions" ADD CONSTRAINT "sessions_mode_check" CHECK ("sessions"."mode" IN ('chat', 'code'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.sessions'::regclass AND conname = 'sessions_model_tier_check') THEN
    ALTER TABLE "sessions" ADD CONSTRAINT "sessions_model_tier_check" CHECK ("sessions"."model_tier" IN ('local', 'cloud-fast'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.messages'::regclass AND conname = 'messages_role_check') THEN
    ALTER TABLE "messages" ADD CONSTRAINT "messages_role_check" CHECK ("messages"."role" IN ('system', 'user', 'assistant', 'tool'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.messages'::regclass AND conname = 'messages_mode_check') THEN
    ALTER TABLE "messages" ADD CONSTRAINT "messages_mode_check" CHECK ("messages"."mode" IN ('chat', 'code'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.messages'::regclass AND conname = 'messages_platform_check') THEN
    ALTER TABLE "messages" ADD CONSTRAINT "messages_platform_check" CHECK ("messages"."platform" IN ('cli', 'web', 'macos', 'ios'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.approval_requests'::regclass AND conname = 'approval_requests_engine_check') THEN
    ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_engine_check" CHECK ("approval_requests"."engine" IN ('mastra', 'opencode'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.approval_requests'::regclass AND conname = 'approval_requests_risk_level_check') THEN
    ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_risk_level_check" CHECK ("approval_requests"."risk_level" IN ('low', 'medium', 'high', 'critical'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.approval_requests'::regclass AND conname = 'approval_requests_status_check') THEN
    ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_status_check" CHECK ("approval_requests"."status" IN ('pending', 'approved', 'denied', 'expired'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.approval_requests'::regclass AND conname = 'approval_requests_decided_by_platform_check') THEN
    ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_decided_by_platform_check" CHECK ("approval_requests"."decided_by_platform" IN ('cli', 'web', 'macos', 'ios'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.push_devices'::regclass AND conname = 'push_devices_platform_check') THEN
    ALTER TABLE "push_devices" ADD CONSTRAINT "push_devices_platform_check" CHECK ("push_devices"."platform" IN ('cli', 'web', 'macos', 'ios'));
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = i.indkey[0]
    WHERE t.oid = 'public.rag_documents'::regclass
      AND i.indisunique
      AND i.indnatts = 1
      AND a.attname = 'source'
  ) THEN
    ALTER TABLE "rag_documents" ADD CONSTRAINT "rag_documents_source_unique" UNIQUE("source");
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.messages'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (session_id) REFERENCES%'
  ) THEN
    ALTER TABLE "messages" ADD CONSTRAINT "messages_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.approval_requests'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE 'FOREIGN KEY (session_id) REFERENCES%'
  ) THEN
    ALTER TABLE "approval_requests" ADD CONSTRAINT "approval_requests_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_sessions_updated_at" ON "sessions" USING btree ("updated_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_sessions_mode_updated" ON "sessions" USING btree ("mode","updated_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_session_created" ON "messages" USING btree ("session_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_session_created_id" ON "messages" USING btree ("session_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_pending_turns" ON "messages" USING btree ("created_at","id") WHERE "messages"."role" = 'user' AND ("messages"."metadata"->>'turnState') IN ('queued', 'running');
--> statement-breakpoint
DO $$
DECLARE
  duplicate_group_count bigint;
  sample_rows text;
  legacy_index_is_unique boolean;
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
      'Matrix migration aborted: % duplicate (session_id, clientRequestId) group(s) exist; resolve them before creating the unique index. Samples: %',
      duplicate_group_count,
      sample_rows;
  END IF;

  SELECT i.indisunique
    INTO legacy_index_is_unique
    FROM pg_class c
    JOIN pg_index i ON i.indexrelid = c.oid
   WHERE c.relname = 'idx_messages_session_client_request'
     AND c.relnamespace = 'public'::regnamespace;

  IF FOUND AND NOT legacy_index_is_unique THEN
    DROP INDEX "idx_messages_session_client_request";
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idx_messages_session_client_request" ON "messages" USING btree ("session_id",("metadata"->>'clientRequestId')) WHERE "messages"."role" = 'user' AND "messages"."metadata" ? 'clientRequestId';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_approval_requests_status" ON "approval_requests" USING btree ("status","created_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_approval_requests_session_id" ON "approval_requests" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_rag_documents_updated_at" ON "rag_documents" USING btree ("updated_at" DESC NULLS LAST);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_devices_device_token" ON "push_devices" USING btree ("device_token");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_sessions_updated_at ON sessions;
--> statement-breakpoint
CREATE TRIGGER trg_sessions_updated_at
    BEFORE UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();
