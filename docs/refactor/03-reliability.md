# Phase 1: Reliability & Operational Cost Optimization

## 1. Durable Turn Queue, Request Idempotency & Crash Recovery (5.1)

- **Data Ownership**: Reused existing Matrix `messages` table (`metadata` JSONB) with zero new database tables.
- **Durable Acceptance**: `POST /api/mastra/matrix/sessions/:id/messages` now calls `SessionTurnQueue.enqueueDurable(...)`, persisting the user message with `metadata.turnState = "queued"` BEFORE returning `HTTP 202`.
- **Idempotency**: Accepts `Idempotency-Key` HTTP header or `SendMessageRequest.clientRequestId` (added to `contracts/schemas/interaction.schema.json` and regenerated for TS + Swift). Deduplicates both concurrent in-flight retries and persisted retries without creating duplicate user messages.
- **Transcript Consistency**: `listMessages` and `countMessages` exclude unstarted `turnState = 'queued'` rows so clients never see duplicate bubbles alongside `queuedTurns`, and `abort`/`truncate` deletes unstarted queued rows cleanly.
- **Crash Recovery**: `SessionTurnQueue.recoverPendingTurns()` runs on server boot:
  - `turnState === "queued"` (never started, zero side effects) -> re-enqueued in original FIFO order across sessions.
  - `turnState === "running"` (interrupted mid-execution, potential side effects) -> marked `interrupted` with an explicit recoverable assistant error marker; NEVER blindly re-executed.

## 2. SSE Reconnect, Replay Window & Restart Detection (5.2)

- **Instance Identity**: `SSEEventBus` generates a per-boot `instanceId`, embeds it in event IDs (`${instanceId}-${timestamp}-${sequence}`), advertises `X-Matrix-Server-Instance` on SSE responses, and includes `serverInstanceId`, `resyncRequired`, and `resyncReason` (`server_restarted` | `replay_window_expired`) in `HeartbeatPayload`.
- **Memory Bounds**: Added configurable caps for `maxActiveStreams` (default 100), `activeStreamTtlMs` (default 30m), `maxSubscribers` (default 500), `maxPartsPerStream` (default 500), and `maxDiffsPerStream` (default 200), plus automatic eviction of subscribers whose listeners throw.
- **Client SDK**: `OmniClient.subscribeEvents` deduplicates replayed event IDs (bounded 512-entry ring), detects server restarts / replay expiry, and invokes `onResyncRequired(reason)`.

## 3. Image Asset Reference Transfer (5.3)

- **Managed Asset Endpoints**: Added `GET /api/mastra/matrix/assets/:assetId`, `/thumb`, and `/meta` in `agent-server/src/routes/asset-routes.ts` confined strictly to `MLX_IMAGE_OUTPUT_DIR` (rejecting traversal, non-image extensions, and SVG), protected by Host/Origin/Bearer auth (supporting `?token=` on GET for `<img>` tags on remote clients).
- **Thumbnail Generation**: `infra/mlx-imagegen/server.py` now generates bounded thumbnails (`thumbs/<filename>`, max 384px), exposes `GET /images/{filename}/thumb`, and returns `assetId`, `url`, and `thumbnailUrl` while preserving `MLX_IMAGE_RETURN_BASE64=1` default until all clients complete end-to-end verification.
- **Client Rendering**: `markdown-renderer` (`extractImageResult` & `ImageGenerationCard`) prefers `thumbnailUrl` (`loading="lazy"`) for inline cards and `fullUrl` for fullscreen/download, while remaining 100% backward compatible with historical inline Base64 messages.
- **Quantified Payload Reduction**: Representative 1024×1024 PNG (~1.5 MiB binary -> ~2.0 MiB Base64 JSON) shrinks to `< 512 bytes` as an asset reference (> 5,000× reduction in tool-result/SSE/DB/WebView Bridge payload size).

## 4. Python `uv` Environment & Cloud Deployer Pruning (5.4 / 5.5)

- **Python `uv`**: Added `infra/pyproject.toml` (`requires-python = ">=3.11,<3.14"`, extras: `lm`, `embeddings`, `imagegen`, `vlm`, `all`), `resolve_matrix_python()` in `infra/scripts/_common.sh` (prefers `infra/.venv`, falls back to existing `python3` without touching HF model caches), and updated `bootstrap-macos.sh`, `start-all.sh`, `restart-mlx.sh`, `restart-imagegen.sh`, `restart-vlm.sh`. Legacy `requirements.txt` files retained as fallback; `uv.lock` generation noted as pending on machines with `uv` installed.
- **Cloud Deployers**: Removed top-level static imports of `@mastra/deployer-vercel`, `@mastra/deployer-cloudflare`, and `@mastra/deployer-netlify` from `src/mastra/deployer.ts`, switching to lazy dynamic ESM `import()` only when `MASTRA_DEPLOYER !== "none"`. Default local Bun + Hono startup loads zero cloud deployer bundles.

## 5. CI Hardening (5.6)

- Fixed `.github/workflows/ci.yml` shell check from `bash -n infra/scripts/*.sh` to a per-file `for` loop covering `infra/scripts/*.sh` and `apple-stack/macOS-App/Plugins/build-webview-bundle.sh`.
- Added `infra/common/security.py` to `py_compile`, added `python3 -m unittest discover -s infra/tests -v`, centralized `BUN_VERSION: "1.4.5"`, and added an `ios-simulator` `xcodebuild` verification job.
