# Phase 0: Architecture Audit

## 1. High-Level System Architecture

```mermaid
flowchart LR
  subgraph Clients
    Web["Web (React + Vite + Zustand)"]
    CLI["CLI (OpenTUI + SolidJS)"]
    Mac["macOS App (SwiftUI + WKWebView)"]
    iOS["iOS App (SwiftUI + Live Activity)"]
  end

  subgraph SDKs
    TS_SDK["@matrix-agent/client-sdk + @mastra/client-js"]
    Swift_SDK["AgentCoreKit (Swift 6)"]
  end

  subgraph Server["agent-server (Bun + Hono)"]
    CoreRoutes["Matrix Business Routes (/api/mastra/matrix/*)"]
    MastraServer["@mastra/hono MastraServer (/api/mastra/*)"]
    TurnQueue["SessionTurnQueue (per-session FIFO)"]
    SSEBus["SSEEventBus (replay + ActiveStreamSnapshot)"]
    MastraHub["Unified Mastra Instance"]
    OpenCode["OpenCodeV2Engine (optional)"]
  end

  subgraph Storage["PostgreSQL 16 + pgvector"]
    MatrixDB["Matrix Tables (sessions, messages, approval_requests, rag_documents, push_devices)"]
    MastraDB["Mastra @mastra/pg (threads, memory, workflows, scores, datasets, schedules, traces)"]
  end

  subgraph LocalAI["Local MLX Services (Python FastAPI)"]
    MLX_LM["mlx_lm.server (:8080)"]
    MLX_EMB["mlx-embeddings (:8081)"]
    MLX_IMG["mlx-imagegen (:8082)"]
    MLX_VLM["mlx_vlm.server (:8083)"]
  end

  Web --> TS_SDK
  CLI --> TS_SDK
  Mac --> Swift_SDK
  iOS --> Swift_SDK
  TS_SDK --> CoreRoutes
  TS_SDK --> MastraServer
  Swift_SDK --> CoreRoutes
  Swift_SDK --> MastraServer
  CoreRoutes --> TurnQueue
  CoreRoutes --> SSEBus
  TurnQueue --> MastraHub
  TurnQueue --> OpenCode
  CoreRoutes --> MatrixDB
  MastraHub --> MastraDB
  MastraHub --> LocalAI
```

## 2. Data Ownership (Verified Against `AGENTS.md`)

- **Matrix `core-infra` (Drizzle + `pg.Pool`)**: `sessions`, `messages`, `approval_requests`, `rag_documents`, `push_devices`.
- **Mastra `@mastra/pg` (`PostgresStore` + `PgVector`)**: Agent Memory, Threads, Resources, Workflow Runs/State, Scores, Datasets, Schedules, Observability, Background Tasks, and `matrix_rag_chunks` vector index.
- Both share the same `pg.Pool` from `MatrixPostgresStore.getPool()`, avoiding duplicate connection pools.

## 3. Key Findings for Phase 1 (P0 / P1)

### 3.1 Queued Messages Lost on Server Restart (P0)
- **Files**: `ts-stack/packages/agent-server/src/turns/turn-queue.ts`, `src/routes/core-routes.ts`, `src/app.ts`, `packages/core-infra/src/memory/pgvector-sessions.ts`.
- **Root Cause**:
  1. `POST /sessions/:id/messages` returns `HTTP 202 Accepted` after `turns.enqueue(...)`, which only pushes to an in-memory `Map<string, QueuedTurn[]>`.
  2. The user message is NOT persisted to PostgreSQL until `SessionTurnQueue.runTurn()` starts executing it.
  3. If the server crashes or restarts while turns are queued (or active), accepted queued messages are silently lost with no recovery record.
  4. No request idempotency key (`clientRequestId` / `Idempotency-Key`) exists on `POST /sessions/:id/messages`, so client retries after network blips can duplicate business messages.
  5. Active turns interrupted by a crash leave no explicit interrupted state / recovery marker in persisted messages.

### 3.2 SSE Reconnect, Replay Window Expiry & Restart Detection (P0/P1)
- **Files**: `ts-stack/packages/agent-server/src/bus/sse-bus.ts`, `src/routes/core-routes.ts`, `packages/client-sdk/src/sse.ts`, `packages/client-sdk/src/omni-sse-reducer.ts`, `apple-stack/Packages/AgentCoreKit/`.
- **Findings**:
  1. `SSEEventBus` generates event IDs as `${Date.now()}-${sequence}` without a `serverInstanceId` (or boot epoch). After a server restart, `sequence` resets to `1`, so a reconnecting client sending `Last-Event-ID: ...-42` gets zero replayed events AND no signal that the server restarted or that its replay window expired.
  2. If a client disconnects longer than `maxHistory` (500 events), `subscribe()` silently replays only the partial tail or nothing without emitting a `resync_required` / `stream.resync` hint so the client knows to reload persisted state via `GET /sessions/:id`.
  3. `SSEEventBus` has no cap on `activeStreams` memory growth (e.g., if a stream never emits `message.completed` due to an unhandled failure) or subscriber count / stale stream eviction.

### 3.3 Large Image Base64 Duplication Across Tool Results, SSE, DB & WebView (P1)
- **Files**: `infra/mlx-imagegen/server.py`, `ts-stack/packages/core-infra/src/imagegen/imagegen-provider.ts`, `ts-stack/packages/agent-server/src/mcp/mastra-mcp.ts`, `packages/markdown-renderer/src/`, `apple-stack/`.
- **Findings**:
  1. `infra/mlx-imagegen/server.py` defaults to `MLX_IMAGE_RETURN_BASE64=1`, returning multi-MB base64 PNG strings in JSON.
  2. That base64 string is embedded into MCP tool results, broadcast over SSE (`message.part.updated` / `message.completed`), stored in PostgreSQL `messages.metadata`, and pushed across the WKWebView bridge.
  3. `agent-server` has no authenticated `/assets/:id` and `/assets/:id/thumb` endpoint backed by the managed local images directory, so remote clients (iOS/Web over LAN/Tailscale) cannot fetch images on demand via asset references.

### 3.4 Python Environment Management (P1)
- **Files**: `infra/mlx-embeddings/requirements.txt`, `infra/mlx-imagegen/requirements.txt`, `infra/scripts/bootstrap-macos.sh`, `start-all.sh`, `restart-*.sh`, `infra/launchd/*.plist`.
- **Findings**:
  - Dependencies are scattered across unpinned `requirements.txt` files installed with global/system `pip3`.
  - No `infra/pyproject.toml` or `uv` workflow exists yet. Note: `uv` is not installed in the current environment, so we should author clean `pyproject.toml` + `uv`-first scripts with graceful fallback to existing `python3`/venv environments so existing setups never break.

### 3.5 Cloud Deployer Static Imports & Dependencies (P1)
- **Files**: `ts-stack/packages/agent-server/src/mastra/deployer.ts`, `ts-stack/packages/agent-server/package.json`, `ts-stack/packages/agent-server/src/app.ts`.
- **Findings**:
  - `deployer.ts` statically imports `@mastra/deployer-cloudflare`, `@mastra/deployer-netlify`, and `@mastra/deployer-vercel` at module load time even though default `MASTRA_DEPLOYER=none` runs locally on Bun + Hono.
  - All three deployers should be loaded lazily via dynamic `import()` (or isolated optional entry) and declared as optional/isolated so default local startup never loads cloud deployer bundles.

### 3.6 CI Workflow Gaps (P1)
- **File**: `.github/workflows/ci.yml`.
- **Findings**:
  - Line 26 uses `bash -n infra/scripts/*.sh` (bash only checks the first script argument when passed multiple files!). Must be converted to a per-file `for script in infra/scripts/*.sh; do bash -n "$script" || exit 1; done` loop.
  - Python check misses `infra/common/security.py` and Python unit tests.
  - Missing iOS Simulator build verification job (or step) and `contracts` / `ts-stack` Bun version consistency checks.
