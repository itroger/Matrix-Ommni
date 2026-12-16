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

- [x] 原生能力对照表
  - **修改文件**: `docs/refactor/02-mastra-capability-matrix.md`
  - **实际改动**: 逐一核对本地锁定的 `@mastra/*` 安装版本（`@mastra/core@1.89.0`, `@mastra/memory@1.43.0`, `@mastra/pg@1.40.0`, `@mastra/hono@1.7.31`, `@mastra/evals@1.10.13`, `@mastra/rag@2.8.3`, `@mastra/mcp@2.13.0`, `@mastra/client-js@1.65.0`），输出 13 个核心模块的能力对照表、替换策略、自定义保留原因与 HTTP API 收敛核查。
- [x] Engine 审查
  - **修改文件**: `ts-stack/packages/agent-server/src/guardrails/mastra-guardrails.ts`, `src/memory/mastra-memory.ts`, `src/evals/mastra-evals.ts`
  - **实际改动**: 清理 `checkText` / `summarizeThread` / `evaluateTurn` 中的冗余闭包包装，确认所有保留的自定义适配层均具备明确 Matrix 业务价值（MLX 调度、安全边界、macOS 能力、多端协议）并符合 `AGENTS.md` 规则 15。
- [x] Workflow 重构
  - **修改文件**: `ts-stack/packages/agent-server/src/workflows/shared.ts`, `context-collector.ts`, `memory-archive.ts`, `daily-briefing.ts`, `workspace-audit.ts`, `iterative-research.ts`, `mastra-workflows.ts`
  - **实际改动**: 将 1,178 行 `mastra-workflows.ts` 拆分为 5 个独立业务/子工作流模块及共享 helper，统一复用 Mastra `createWorkflow`/`createStep` 与原生持久化并保持全部 Workflow ID 与公共导出兼容。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mastra-workflows.test.ts`
  - **验证结果**: 7 pass / 0 fail。
- [x] Evals 重构
  - **修改文件**: `ts-stack/packages/agent-server/src/evals/scorers.ts`, `ts-stack/packages/agent-server/src/evals/mastra-evals.ts`
  - **实际改动**: 将 1,492 行 `mastra-evals.ts` 按评估类型拆分出独立的 `scorers.ts`（预置 Code/LLM Scorers、自定义 `createScorer()` 与指标目录），保留 `MatrixEvalsEngine` 的云端优先/本地 MLX 低优先级 Judge 路由与 Mastra `scores` 持久化。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mastra-evals.test.ts packages/agent-server/tests/mastra-guardrails-scorers-vnext.test.ts`
  - **验证结果**: 15 pass / 0 fail。
- [x] Memory 整理 & Vector 兼容检查
  - **修改文件**: `ts-stack/packages/agent-server/src/memory/mastra-memory.ts`, `tests/mastra-memory.test.ts`
  - **实际改动**: 源码核实 `@mastra/pg@1.40.0`、`@mastra/core@1.89.0` 与 `@mastra/memory@1.43.0`：确认 `Memory` 自动建索引未传 `vectorType`（需保留 10 行 `MatrixPgVector` 以支持 2304 维 `halfvec`），且 `TokenLimiterProcessor.countPromptMessageTokens()` 尚未支持 V3 `execution-denied` 与旧 MCP 未封装输出（需保留并导出 `MatrixTokenLimiter`）；补充 2 项完整回归测试覆盖 V2/V3、`execution-denied`、旧 MCP、截断及 `halfvec`。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mastra-memory.test.ts`
  - **验证结果**: 12 pass / 0 fail。
- [x] API 收敛
  - **实际改动**: 全量核查 51 条自定义路由，确认 Agents、Workflows、Memory、Voice STT/TTS、Scores、Datasets、Schedules、Observability 均已收敛至 `@mastra/hono` `MastraServer` 原生端点（`/api/mastra/*`），`/api/mastra/matrix/*` 仅保留 Matrix 业务与本机设备端点。
- [x] Client SDK 重构
  - **修改文件**: `ts-stack/packages/client-sdk/src/http.ts`, `mastra-client.ts`, `assets.ts`, `approvals.ts`, `sessions.ts`, `workspace.ts`, `rag.ts`, `voice.ts`, `streaming.ts`, `client.ts`, `index.ts`
  - **实际改动**: 将 1,120 行单文件 `client-sdk/src/index.ts` 按业务域拆分为 10 个模块，引入统一 `MatrixClientError` 与全方法 `AbortSignal` 支持，继续通过 `@mastra/client-js` 处理原生 Mastra 能力，保持 100% 公共导出兼容。
  - **验证命令**: `cd ts-stack/packages/client-sdk && bun run typecheck && bun test tests`
  - **验证结果**: 16 pass / 0 fail，类型检查零错误。
- [x] OpenCode 集成收敛
  - **实际改动**: 核查 `opencode-engine.ts`、`delegate-opencode-tool.ts`、`opencode-routes.ts` 与 `coding-tools.ts`，确认普通 Chat/Code 统一走 Mastra 主循环（无第二套主 Agent Loop）、简单文件操作已复用 Mastra Tools、重度编程任务通过受审批/写锁保护的 Mastra Tools 委派。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/opencode-*.test.ts` + 全量 TS typecheck (`8/8` 包通过)、`contracts:check`、全量单元测试（`agent-server` 290 pass / 9 skip，其余包全绿；仅 3 个沙盒 `realpath '/private'` EPERM 已知限制）与 `web`/`webview` 生产构建。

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
