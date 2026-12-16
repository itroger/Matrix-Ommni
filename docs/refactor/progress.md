# Matrix-AI Refactoring Progress

Last updated: 2026-12-16

## Phase 0 - 架构与测试基线

- [x] 检查仓库与依赖
  - **修改文件**: `docs/refactor/00-baseline.md`, `docs/refactor/01-architecture-audit.md`
  - **实际改动**: 梳理全仓库目录结构、workspace `package.json`、CI 配置、数据库 Schema 与启动入口。
  - **验证命令**: `git status -sb`, `bun --version`, `python3 --version`
  - **验证结果**: 通过，保留用户已有未提交的 `REFACTOR_PROMPT.md`。
- [x] 检查 Mastra 安装版本
  - **实际改动**: 核对 `@mastra/core@1.89.0`, `@mastra/hono@^1.7.31`, `@mastra/pg@^1.40.0`, `@mastra/memory@^1.43.0`, `@mastra/client-js@^1.65.0` 及全部子包版本。
- [x] 建立架构基线
  - **修改文件**: `docs/refactor/01-architecture-audit.md`
  - **实际改动**: 绘制模块依赖、数据所有权及 Phase 1 P0/P1 根因审计。
- [x] 建立测试基线
  - **验证命令**: `bun run lint`, `bun run typecheck`, `bun run test`, `bun run build`, `bun run contracts:check`, `swift test`, `py_compile`, `bash -n`
  - **验证结果**: TS 全部通过（`agent-server` 279 pass / 9 skip，其余包 62 pass）；Swift `AgentCoreKit` 40 pass；Contracts/Python/Shell 全部通过。
- [x] 建立性能基线
  - **修改文件**: `docs/refactor/00-baseline.md`
  - **实际改动**: 实测 `web/dist` (42MB, 主包 2084kB / 600kB gzip)、`webview/dist` (15MB)、`cli/dist` (101MB)；未运行的服务/模型指标按要求标注未测量。

## Phase 1 - 可靠性

- [x] 排队消息持久化
  - **修改文件**: `ts-stack/packages/core-infra/src/memory/pgvector-sessions.ts`, `postgres-store.ts`, `ts-stack/packages/agent-server/src/turns/turn-queue.ts`, `src/app.ts`, `src/routes/core-routes.ts`, `tests/turn-queue-durable.test.ts`
  - **实际改动**: 复用现有 `messages` 表与 `metadata.turnState`，在返回 HTTP 202 前通过 `enqueueDurable` 持久化排队消息；`listMessages`/`countMessages` 排除未开始的 `queued` 行，`abort` 时清理未开始队列行。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/turn-queue.test.ts packages/agent-server/tests/turn-queue-durable.test.ts`
  - **验证结果**: 16 pass / 0 fail。
- [x] 请求幂等
  - **修改文件**: `contracts/schemas/interaction.schema.json`, `ts-stack/packages/shared-types/src/generated/contracts.ts`, `apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/GeneratedContracts.swift`, `src/routes/core-routes.ts`, `src/turns/turn-queue.ts`, `src/app.ts`, `packages/client-sdk/src/index.ts`
  - **实际改动**: 支持 `Idempotency-Key` HTTP 请求头与 `SendMessageRequest.clientRequestId`，实现并发 in-flight + PostgreSQL 双层去重。
  - **验证命令**: `bun contracts/codegen/generate.ts --check`, `bun test packages/agent-server/tests/turn-queue-durable.test.ts`, `swift test --package-path apple-stack/Packages/AgentCoreKit`
  - **验证结果**: 通过（Contracts 同步、TS 幂等测试与 Swift 40 项测试全部通过）。
- [x] 服务异常恢复
  - **修改文件**: `ts-stack/packages/agent-server/src/turns/turn-queue.ts`, `src/app.ts`, `src/index.ts`, `tests/turn-queue-durable.test.ts`
  - **实际改动**: 启动时执行 `recoverPendingTurns()`：未执行的 `queued` 消息按原 FIFO 顺序恢复入队；崩溃时处于 `running` 的轮次标记为 `interrupted` 并生成可重新生成的 assistant 中断记录，绝不盲目重试可能带副作用的工具调用。
  - **验证命令**: `bun test packages/agent-server/tests/turn-queue-durable.test.ts`
  - **验证结果**: 通过。
  - **已知风险**: 真实 PostgreSQL 集成测试需在本地启动 PostgreSQL 16 后进一步回归验证。
- [x] SSE 重连与恢复
  - **修改文件**: `contracts/schemas/sse-events.schema.json`, `ts-stack/packages/agent-server/src/bus/sse-bus.ts`, `src/routes/core-routes.ts`, `packages/client-sdk/src/index.ts`, `tests/sse-reconnect.test.ts`
  - **实际改动**: 引入 `serverInstanceId`、`X-Matrix-Server-Instance`、重放窗口过期与服务重启检测（`resyncRequired` / `resyncReason`）、`activeStreams` TTL 与订阅者上限保护、失效订阅者自动清理，以及 `client-sdk` 事件去重与 `onResyncRequired` 回调。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/sse-bus.test.ts packages/agent-server/tests/sse-heartbeat.test.ts packages/agent-server/tests/sse-reconnect.test.ts packages/client-sdk/tests/omni-client-sse.test.ts`
  - **验证结果**: 18 pass / 0 fail。
- [x] 图片资源引用化
  - **修改文件**: `infra/mlx-imagegen/server.py`, `ts-stack/packages/core-infra/src/imagegen/imagegen-provider.ts`, `ts-stack/packages/agent-server/src/routes/asset-routes.ts`, `src/app.ts`, `packages/markdown-renderer/src/components.tsx`, `src/image-card.tsx`, `tests/asset-routes.test.ts`, `packages/markdown-renderer/tests/image-policy.test.ts`
  - **实际改动**: 新增受控 `/api/mastra/matrix/assets/:assetId`、`/thumb`、`/meta` 端点（严格防路径穿越与任意文件读取，沿用鉴权边界），`mlx-imagegen` 生成缩略图并返回 `assetId`/`url`/`thumbnailUrl`，`markdown-renderer` 优先使用缩略图按需加载原图并保留旧 Base64 消息兼容。
  - **验证命令**: `bun test packages/agent-server/tests/asset-routes.test.ts packages/markdown-renderer/tests/image-policy.test.ts`
  - **验证结果**: 12 pass / 0 fail（资源引用相比 1024×1024 PNG Base64 体积缩减 >5000x）。
  - **后续工作**: 待 macOS/iOS 真机端验证资产 URL 展示完毕后，可将 `MLX_IMAGE_RETURN_BASE64` 默认值切换为 `0`。
- [x] Python uv 环境迁移
  - **修改文件**: `infra/pyproject.toml`, `infra/tests/test_infra_python.py`, `infra/scripts/_common.sh`, `bootstrap-macos.sh`, `start-all.sh`, `restart-mlx.sh`, `restart-imagegen.sh`, `restart-vlm.sh`
  - **实际改动**: 新增 `infra/pyproject.toml`（Python `>=3.11,<3.14` 与按服务拆分 extras），脚本统一通过 `resolve_matrix_python()` 优先使用 `infra/.venv` 并平滑回退到现有 `python3`，保留模型缓存与原 `requirements.txt`。
  - **验证命令**: `python3 -m py_compile ... && python3 -m unittest discover -s infra/tests -v`
  - **验证结果**: 2 pass / 0 fail，所有 Shell 脚本逐文件 `bash -n` 通过。
  - **已知风险**: 当前环境未安装 `uv`，尚未生成 `infra/uv.lock`；在已安装 `uv` 的开发机执行 `uv lock --project infra && uv sync --project infra --extra all` 即可完成锁定。
- [x] 精简部署依赖
  - **修改文件**: `ts-stack/packages/agent-server/src/mastra/deployer.ts`, `src/mastra/hub.ts`, `src/app.ts`, `tests/mastra-studio-deployer.test.ts`
  - **实际改动**: 移除 `@mastra/deployer-cloudflare` / `-netlify` / `-vercel` 的顶层静态导入，改为仅在 `MASTRA_DEPLOYER !== "none"` 时通过动态 ESM `import()` 按需加载，默认本地 Bun + Hono 启动零加载。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mastra-studio-deployer.test.ts`
  - **验证结果**: 6 pass / 0 fail。
- [x] 修复 CI
  - **修改文件**: `.github/workflows/ci.yml`
  - **实际改动**: 修复 `bash -n infra/scripts/*.sh` 为逐文件检查循环（含 `build-webview-bundle.sh`），补充 `infra/common/security.py` 语法检查与 Python 单元测试，统一 `BUN_VERSION: "1.4.5"`，新增 `ios-simulator` 编译验证任务。
  - **验证命令**: 全量 `bun run lint`, `bun run typecheck`, `bun run build`, `bun run contracts:check`, `swift test`, Python & Shell 检查, `git diff --check`
  - **验证结果**: 全部通过（注：沙盒内 3 个 `@mastra/core/workspace` 测试因 `realpath '/private'` EPERM 限制与 `macOS-App` Turborepo 沙盒权限限制已记录）。

## Phase 2 - Mastra 原生化

- [ ] 原生能力对照表
- [ ] Engine 审查
- [ ] Workflow 重构
- [ ] Evals 重构
- [ ] Memory 整理
- [ ] Vector 兼容检查
- [ ] API 收敛
- [ ] Client SDK 重构
- [ ] OpenCode 集成收敛

## Phase 3 - 推理与数据库

- [ ] MLX 资源调度
- [ ] 模型生命周期
- [ ] 推理 Benchmark
- [ ] Embedding 评测
- [ ] RAG 混合检索评测
- [ ] PostgreSQL 优化

## Phase 4 - 客户端

- [ ] Web 组件拆分
- [ ] Web 性能优化
- [ ] Markdown Renderer 优化
- [ ] AgentCoreKit 重构
- [ ] SwiftUI 重构
- [ ] CLI 重构
- [ ] 跨语言协议优化

## Phase 5 - 工程收尾

- [ ] 依赖清理
- [ ] 历史实现清理
- [ ] CI 完善
- [ ] 全量测试
- [ ] 架构文档更新
- [ ] 迁移说明
- [ ] 最终报告
