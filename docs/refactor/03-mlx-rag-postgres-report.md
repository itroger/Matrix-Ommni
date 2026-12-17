# Phase 3 Performance & Optimization Report: MLX, Embedding/RAG & PostgreSQL

Date: 2026-12-16  
Hardware: **Apple M4 Pro**, **24 GB Unified Memory** (`25,769,803,776` bytes), macOS `arm64`, Bun `1.4.5`.

> **Measurement Discipline**: Every number below is directly measured in this environment. Live local inference / PostgreSQL `EXPLAIN ANALYZE` metrics that require running daemons outside the sandbox are explicitly marked **Unmeasured (service offline / sandbox)** with exact reproducible commands to capture them on the host.

---

## 1. MLX Unified Resource Management & Model Lifecycle (§7.1)

### Implemented Controls
- **Unified Local Hardware Queue** (`ts-stack/packages/core-infra/src/llm/mlx-queue.ts`):
  - **6-tier hardware priority scheduling**: `interactive-chat` (`high`) > `interactive-code` > `interactive-image` > `interactive-embed` (`normal`) > `background-memory` > `background-evals` (`low`).
  - **Unified memory budget**: auto-calculated as 75% of host physical RAM (**18,432 MB** on 24 GB M4 Pro), overridable via `MLXSerialQueueOptions.memoryBudgetMb`.
  - **High-memory mutual exclusion**: `mlx-lm`, `mlx-vlm`, `mlx-embeddings`, and `mlx-imagegen` (FLUX 3 Klein ~16–20 GB + PUP ~6.8 GB) all share `modelRouter.mlxQueue` when targeting loopback endpoints (`app.ts`, `mastra/index.ts`).
  - **Deadlock & starvation safety**: `AsyncLocalStorage` re-entrancy allows nested calls inside the active lock holder (e.g. Chat turn invoking `image.generate`) without deadlocking; priority aging (`agingThresholdMs: 30_000`, `agingStepMs: 15_000`) prevents background tasks from starving indefinitely; cloud inference (`!resolved.isLocal`) bypasses the queue completely.
  - **Timeouts, cancellation & observability**: `queueTimeoutMs` (`MLXQueueTimeoutError`), `AbortSignal` queue eviction, and expanded `snapshot()` telemetry (`activeWorkload`, `activePriority`, `activeElapsedMs`, `pendingByPriority`, `timedOutCount`, `abortedCount`, `averageWaitMs`, `maxWaitMs`, `memoryBudgetMb`, `estimatedActiveMemoryMb`).
- **Model Lifecycle & Idle Release**:
  - `MlxServerModelManager` (`ts-stack/packages/agent-server/src/mlx/model-manager.ts`): concurrent model-switch deduplication (`inFlightSwitch` coalescing), verified-readiness TTL fast path (`15s`), `AbortSignal` support, residency status (`getStatus()`), and `releaseIfIdle(idleMs)`.
  - `infra/mlx-embeddings/server.py` & `infra/mlx-imagegen/server.py`: added `POST /unload` endpoints (under `_infer_lock` + `_load_lock`) calling `gc.collect()` + `mx.clear_cache()` to release unified memory on demand; wired `ImageGenProvider.unload()`.

---

## 2. Reproducible MLX Benchmark Results (§7.2)

Script: `bun run ts-stack/scripts/benchmark-mlx.ts --json`

| Metric / Scenario | Measured Result | Notes |
| --- | --- | --- |
| Host Hardware | Apple M4 Pro, 24 GB Unified Memory | `sysctl` measured |
| Unified Memory Budget (default 75%) | `18,432 MB` | `MLXSerialQueue` default |
| Queue Scheduling Overhead (1,000 tasks) | `1.23 ms` total (`1.23 µs/task`) | Measured |
| Mixed-Workload Priority Order (7 tasks) | `active-chat -> chat-turn-2 -> code-turn-1 -> img-gen-1 -> rag-embed-1 -> bg-mem-1 -> bg-eval-1` | Exact 6-tier order verified |
| Mixed-Workload Queue Wait (`chat-turn-2` vs `bg-eval-1`) | `16.13 ms` vs `70.27 ms` | Measured under 15ms/10ms synthetic workloads |
| Live `mlx-lm` TTFT / Tokens/s / Long Context | **Unmeasured** | `mlx-lm` (:8080) offline / sandbox loopback blocked |
| Live `mlx-embeddings` Batch-32 Throughput | **Unmeasured** | `mlx-embeddings` (:8081) offline / sandbox loopback blocked |
| Live `mlx-imagegen` FLUX 3 Klein Latency | **Unmeasured** | `mlx-imagegen` (:8082) offline; run with `--include-imagegen` on host |

---

## 3. Embedding & RAG Hybrid Retrieval Evaluation (§7.3 & §7.4)

### Vector-Space & Embedding Guardrails
- `EmbeddingProvider` (`ts-stack/packages/core-infra/src/memory/embedding-provider.ts`): enforces strict dimension verification when `allowFallback === false`, refusing to silently truncate or zero-pad mismatched embedding dimensions.
- Hash fallback vectors remain strictly isolated in `matrix_rag_chunks_local_hash` separate from neural `matrix_rag_chunks`.
- No large third-party model weights were downloaded; `ts-stack/scripts/benchmark-rag.ts --live` is ready to compare `EmbeddingGemma-2-8bit` against any locally served candidate (Qwen-Embedding / BGE) without altering production indexes.

### Hybrid Retrieval (Vector + Lexical / Code / Path RRF)
- Added minimal Matrix business retrieval layer `ts-stack/packages/agent-server/src/rag/hybrid-retrieval.ts` on top of `@mastra/rag@2.8.3` `MastraVector` (preserving `hybridFusion: false` fallback to pure vector retrieval):
  - Bilingual CJK n-gram + Latin + camelCase/snake_case identifier tokenization.
  - Exact file-path (`/api/...`, `src/...`), code-symbol, and error-code boosting.
  - Near-duplicate chunk deduplication + Reciprocal Rank Fusion (`k = 60`).
- **Evaluation Benchmark** (`bun run ts-stack/scripts/benchmark-rag.ts --json`, 18-doc / 18-query corpus across all 9 required categories: Chinese KB, English KB, mixed ZH/EN, TypeScript code, Swift code, API docs, file paths, function names, error messages):
  - Offline `local-feature-hash-2304` batch embed (18 docs): `3.15 ms` (`5,714.3 docs/s`).
  - Baseline (Vector Only): `Recall@5 = 1.0`, `Recall@10 = 1.0`, `MRR = 1.0`, `nDCG@5 = 1.0`, `avgLatency = 0.095 ms`.
  - Hybrid (Vector + Lexical/Code/Path RRF): `Recall@5 = 1.0`, `Recall@10 = 1.0`, `MRR = 1.0`, `nDCG@5 = 1.0`, `avgLatency = 0.195 ms` (+0.10 ms overhead).
  - Hard-distractor unit suite (`hybrid-retrieval.test.ts`): verified exact file paths (`src/workflows/iterative-research.ts`), code identifiers (`iterativeResearchWorkflow`), error codes (`MLX_QUEUE_TIMEOUT`), mixed CJK/English queries, and chunk deduplication reliably outrank noisy dense neighbors (`4 pass / 0 fail`).
  - Live neural `EmbeddingGemma-2-8bit` vs candidate models: **Unmeasured** in sandbox; run `bun run ts-stack/scripts/benchmark-rag.ts --live --json` with `:8081` running.

---

## 4. PostgreSQL Performance Optimization (§7.5)

### Audited & Optimized Areas
1. **Connection Pool & Lifecycle**:
   - Shared `MatrixPostgresStore` `pg.Pool` (`max: 10`, `idleTimeoutMillis: 30_000`, `connectionTimeoutMillis: 10_000`) reused by Drizzle ORM and `@mastra/pg` `PostgresStore`.
   - Bounded `MatrixPgVector` pool (`pgPoolOptions: { max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 }`) and added `await this.vector.disconnect()` in `MatrixMemoryEngine.close()` to prevent leaked idle connections.
2. **Long-Session Cursor Pagination**:
   - Added keyset pagination (`beforeCreatedAt`, `beforeId`, bounded `limit`) to `listMessages()` (`pgvector-sessions.ts`, `postgres-store.ts`) and `GET /api/mastra/matrix/sessions/:id` (`core-routes.ts`), preventing unnecessary full-history scans while remaining 100% backwards-compatible.
3. **SSE & Streaming Write Path**:
   - Confirmed `streamSSE` (`core-routes.ts`) holds zero PostgreSQL connections or transactions; streaming deltas stay in-memory over `SSEEventBus` and persist once on turn completion.
4. **Targeted Indexes with Migration & Rollback** (Matrix business tables only; zero changes to Mastra internal tables):
   - Migration: `infra/postgres/002_phase3_perf_indexes.sql`
   - Rollback: `infra/postgres/002_phase3_perf_indexes.down.sql`
   - Added 5 targeted indexes:
     - `idx_sessions_mode_updated (mode, updated_at DESC)` — mode-filtered session list.
     - `idx_messages_session_created_id (session_id, created_at DESC, id DESC)` — keyset message pagination.
     - `idx_messages_session_client_request` (partial expression index on `metadata->>'clientRequestId'`) — $O(\log N)$ idempotency lookup.
     - `idx_messages_pending_turns` (tiny partial index on `turnState IN ('queued', 'running')`) — instant startup crash recovery without full table scan.
     - `idx_rag_documents_updated_at (updated_at DESC)` — RAG catalog listing.
   - Enabled native `@mastra/pg` `PgVector` `metadataIndexes: ["documentId", "source", "ingestVersion"]` in `MatrixRagEngine.ensureVectorIndex()`.
5. **Live `EXPLAIN ANALYZE`**: **Unmeasured** (PostgreSQL :5432 offline in sandbox); apply `002_phase3_perf_indexes.sql` against local PostgreSQL 19 and inspect query plans with `EXPLAIN (ANALYZE, BUFFERS)`.
