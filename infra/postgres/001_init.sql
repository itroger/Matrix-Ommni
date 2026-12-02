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
    embedding   vector(1536),
    importance  REAL NOT NULL DEFAULT 0.5 CHECK (importance >= 0.0 AND importance <= 1.0),
    metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memory_entries_source_kind ON memory_entries (source_mode, kind);
CREATE INDEX IF NOT EXISTS idx_memory_entries_embedding_hnsw
    ON memory_entries USING hnsw (embedding vector_cosine_ops);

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
