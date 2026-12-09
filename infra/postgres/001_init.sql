-- ============================================================================
-- Matrix Agent PostgreSQL 16 + pgvector Initialization Schema
-- Shared memory store + cross-device session mapping + approval audit log
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "vector";

-- 1. Cross-device session mapping table (bridges Mastra thread <-> OpenCode V2 session)
CREATE TABLE IF NOT EXISTS sessions (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    mode                TEXT NOT NULL CHECK (mode IN ('chat', 'code')) DEFAULT 'chat',
    title               TEXT NOT NULL DEFAULT 'New Session',
    workspace_path      TEXT,
    mastra_thread_id    TEXT,
    opencode_session_id TEXT,
    model_tier          TEXT NOT NULL CHECK (model_tier IN ('auto', 'local', 'cloud-fast', 'cloud-reasoning')) DEFAULT 'auto',
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_updated_at ON sessions (updated_at DESC);

-- 2. Unified conversation timeline across Chat Mode and Code Mode
CREATE TABLE IF NOT EXISTS messages (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    session_id  UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    role        TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
    mode        TEXT NOT NULL CHECK (mode IN ('chat', 'code')),
    platform    TEXT CHECK (platform IN ('cli', 'web', 'macos', 'ios')),
    content     TEXT NOT NULL,
    metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages (session_id, created_at ASC);

-- 3. Shared semantic long-term memory (pgvector) used by both Mastra & OpenCode V2
CREATE TABLE IF NOT EXISTS memory_entries (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    session_id  UUID REFERENCES sessions(id) ON DELETE SET NULL,
    source_mode TEXT NOT NULL CHECK (source_mode IN ('chat', 'code', 'system')),
    kind        TEXT NOT NULL CHECK (kind IN ('fact', 'preference', 'decision', 'code_context', 'summary')),
    content     TEXT NOT NULL,
    embedding   vector(2304),
    importance  REAL NOT NULL DEFAULT 0.5 CHECK (importance >= 0.0 AND importance <= 1.0),
    metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_source_kind ON memory_entries (source_mode, kind);
CREATE INDEX IF NOT EXISTS idx_memory_entries_embedding_hnsw
    ON memory_entries USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- 4. High-risk tool approval suspension & audit log
CREATE TABLE IF NOT EXISTS approval_requests (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    session_id          UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    engine              TEXT NOT NULL CHECK (engine IN ('mastra', 'opencode')),
    tool_name           TEXT NOT NULL,
    risk_level          TEXT NOT NULL CHECK (risk_level IN ('low', 'medium', 'high', 'critical')),
    summary             TEXT NOT NULL,
    payload             JSONB NOT NULL DEFAULT '{}'::jsonb,
    status              TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')) DEFAULT 'pending',
    decided_by_platform TEXT CHECK (decided_by_platform IN ('cli', 'web', 'macos', 'ios')),
    reason              TEXT,
    expires_at          TIMESTAMPTZ,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at          TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_approval_requests_status ON approval_requests (status, created_at DESC);
-- FK lookup index: approval audit history per session (cascade delete path).
CREATE INDEX IF NOT EXISTS idx_approval_requests_session_id ON approval_requests (session_id);
-- FK lookup index for memory entries scoped to a session.
CREATE INDEX IF NOT EXISTS idx_memory_entries_session_id ON memory_entries (session_id);

-- 5. RAG knowledge base (documents + chunked embeddings), mirrors `ensureRagSchema()`
--    in core-infra/pgvector-rag.ts.
CREATE TABLE IF NOT EXISTS rag_documents (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source        TEXT NOT NULL UNIQUE,
    title         TEXT NOT NULL,
    doc_type      TEXT NOT NULL DEFAULT 'text',
    content_hash  TEXT NOT NULL,
    chunk_count   INTEGER NOT NULL DEFAULT 0,
    metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rag_chunks (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    document_id  UUID NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
    chunk_index  INTEGER NOT NULL,
    content      TEXT NOT NULL,
    embedding    vector(2304) NOT NULL,
    metadata     JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rag_chunks_document_id ON rag_chunks (document_id);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_hnsw
    ON rag_chunks USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
    WITH (m = 16, ef_construction = 64);

-- 6. APNs push-device registry, mirrors `ensurePushSchema()`.
CREATE TABLE IF NOT EXISTS push_devices (
    platform              TEXT NOT NULL CHECK (platform IN ('cli', 'web', 'macos', 'ios')),
    device_token          TEXT NOT NULL,
    live_activity_token   TEXT,
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (platform, device_token)
);

-- 7. Mastra operational persistence, mirrors `ensureOpsSchema()`.
CREATE TABLE IF NOT EXISTS workflow_snapshots (
    workflow_name  TEXT NOT NULL,
    run_id         TEXT NOT NULL,
    snapshot       JSONB NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (workflow_name, run_id)
);

CREATE TABLE IF NOT EXISTS eval_runs (
    id             UUID PRIMARY KEY,
    source         TEXT NOT NULL,
    session_id     UUID REFERENCES sessions(id) ON DELETE SET NULL,
    model_id       TEXT,
    input_preview  TEXT NOT NULL,
    output_preview TEXT NOT NULL,
    scores         JSONB NOT NULL,
    details        JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_eval_runs_created_at ON eval_runs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_eval_runs_session_id ON eval_runs (session_id);

CREATE TABLE IF NOT EXISTS telemetry_spans (
    trace_id      TEXT NOT NULL,
    span_id       TEXT NOT NULL,
    name          TEXT NOT NULL,
    status        TEXT NOT NULL,
    start_time    TIMESTAMPTZ NOT NULL,
    duration_ms   INTEGER NOT NULL,
    attributes    JSONB NOT NULL DEFAULT '{}'::jsonb,
    error_message TEXT,
    PRIMARY KEY (trace_id, span_id)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_spans_start_time ON telemetry_spans (start_time DESC);

-- Auto-update updated_at trigger on sessions
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sessions_updated_at ON sessions;
CREATE TRIGGER trg_sessions_updated_at
    BEFORE UPDATE ON sessions
    FOR EACH ROW
    EXECUTE FUNCTION set_updated_at();
