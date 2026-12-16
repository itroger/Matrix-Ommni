# Phase 0: Baseline Snapshot

Recorded on: 2026-12-16
Branch: `main` (existing uncommitted file `REFACTOR_PROMPT.md` preserved)

## 1. Runtime & Toolchain Versions

| Component | Installed / Configured Version | Notes |
|---|---|---|
| Bun | `1.4.5` | `packageManager: bun@1.4.5` in `ts-stack/package.json` |
| Turborepo | `2.11.15` | Local cache enabled |
| Biome | `^2.6.11` | Lint + format |
| TypeScript | `^5.8.0` (root), `5.9.3` (`agent-server`) | Strict mode |
| Python | `3.13.5` | `uv` not installed in current PATH |
| PostgreSQL | `psql` at `/opt/homebrew/bin/psql` | Local server stopped (`/tmp:5432 - no response`) during baseline |
| Swift | Swift 6 (macOS 14+ target) | `AgentCoreKit` + `macOS-App` + `iOS-App` |

## 2. Installed Mastra Ecosystem Versions

| Package | Version (`package.json`) |
|---|---|
| `@mastra/core` | `1.89.0` (root override) |
| `@mastra/hono` | `^1.7.31` |
| `@mastra/pg` | `^1.40.0` |
| `@mastra/memory` | `^1.43.0` |
| `@mastra/rag` | `^2.8.3` |
| `@mastra/mcp` | `^2.13.0` |
| `@mastra/evals` | `^1.10.13` |
| `@mastra/observability` | `^1.25.1` |
| `@mastra/otel-exporter` | `^1.6.5` |
| `@mastra/loggers` | `^1.3.12` |
| `@mastra/voice-openai` | `^0.13.5` |
| `@mastra/voice-openai-realtime` | `^0.14.12` |
| `@mastra/client-js` | `^1.65.0` |
| `@mastra/deployer-cloudflare` | `^1.3.3` |
| `@mastra/deployer-netlify` | `^1.2.48` |
| `@mastra/deployer-vercel` | `^1.2.48` |
| `mastra` (devDep CLI) | `^1.43.0` |

## 3. Quality & Test Baseline

| Check | Command | Result | Details |
|---|---|---|---|
| Biome Lint | `cd ts-stack && bun run lint` | PASS (exit 0) | 272 files checked in 61ms; 60 warnings, 43 infos (0 errors) |
| TypeScript Typecheck | `cd ts-stack && bun run typecheck` | PASS (8/8 packages) | All 8 workspaces pass `tsc --noEmit` |
| TS Unit Tests (`agent-server`) | `bun test tests` | PASS (279 pass, 9 skip, 0 fail) | 9 skipped tests require live PostgreSQL (`OMNI_PG_INTEGRATION_URL`), live OpenCode, or live MLX |
| TS Unit Tests (other packages) | `bun test ...` | PASS (62 pass, 0 fail) | `shared-types` (14), `client-sdk` (16), `markdown-renderer` (9), `cli` (3), `web` (20) |
| TS Build | `cd ts-stack && bun run build` | PASS (3/3 build targets) | `web`, `webview`, `cli` |
| Contracts Drift Check | `cd ts-stack && bun run contracts:check` | PASS (exit 0) | TS & Swift generated contracts in sync |
| Python Syntax | `python3 -m py_compile ...` | PASS (exit 0) | `mlx-embeddings/server.py`, `mlx-imagegen/server.py`, `common/security.py` |
| Shell Syntax | `for s in infra/scripts/*.sh; do bash -n "$s"; done` | PASS (exit 0) | All 11 scripts valid |
| Swift Tests (`AgentCoreKit`) | `swift test --package-path apple-stack/Packages/AgentCoreKit` | PASS (40 pass, 0 fail) | XCTest suite passes in 0.014s |
| Swift Build (`macOS-App`) | `swift build --package-path apple-stack/macOS-App` | BLOCKED in sandbox | `WebViewBundlePlugin` runs `turbo` without `HOME=/tmp`, hitting sandbox restriction on `~/Library/Application Support/com.vercel.cli/auth.json` |
| PostgreSQL Integration | `pgvector-integration.test.ts` | NOT MEASURED | Local PostgreSQL service not running in current environment |

## 4. Build & Performance Baseline (Measured)

| Metric | Measured Value | Notes |
|---|---|---|
| `ts-stack/apps/web/dist` total size | `42 MB` | Main entry chunk `index-*.js`: `2,084.33 kB` (`600.22 kB` gzip) |
| `ts-stack/apps/webview/dist` total size | `15 MB` | Embedded into macOS/iOS WKWebView |
| `ts-stack/apps/cli/dist` total size | `101 MB` | Standalone compiled Bun binary `dist/matrix-agent` |
| Server startup time / idle RSS | Not measured | Local Postgres not running |
| MLX cold start / TTFT / Tokens/s | Not measured | Live MLX models not loaded in baseline environment |
| DB query / RAG latency | Not measured | Local Postgres not running |
