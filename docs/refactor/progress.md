# Matrix-AI Refactoring Progress

Last updated: 2026-12-17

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

- [x] MLX 资源调度
  - **修改文件**: `ts-stack/packages/core-infra/src/llm/mlx-queue.ts`, `model-router.ts`, `embedding-provider.ts`, `imagegen-provider.ts`, `ts-stack/packages/agent-server/src/app.ts`, `src/mastra/index.ts`, `tests/mlx-resource-queue.test.ts`
  - **实际改动**: 升级 `MLXSerialQueue` 为 Apple Silicon 统一内存资源控制器（6 级硬件优先级、防饥饿老化、队列超时 `MLXQueueTimeoutError`、请求取消、重入防死锁、云端不阻塞、统一内存预算与完整观测指标），并将本地 `mlx-lm`/`mlx-vlm`/`mlx-embeddings`/`mlx-imagegen` 接入共享队列互斥调度。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mlx-resource-queue.test.ts packages/agent-server/tests/embedding-provider.test.ts`
  - **验证结果**: 18 pass / 0 fail。
- [x] 模型生命周期
  - **修改文件**: `ts-stack/packages/agent-server/src/mlx/model-manager.ts`, `infra/mlx-embeddings/server.py`, `infra/mlx-imagegen/server.py`
  - **实际改动**: 为 `MlxServerModelManager` 增加并发切模去重（`inFlightSwitch` 合并）、就绪状态短 TTL 快速路径、`AbortSignal` 取消、驻留状态统计与空闲释放 `releaseIfIdle()`；为 `mlx-embeddings` 与 `mlx-imagegen` 增加 `POST /unload` 主动释放权重与 MLX 缓存接口。
  - **验证命令**: `python3 -m py_compile infra/mlx-embeddings/server.py infra/mlx-imagegen/server.py && python3 -m unittest discover -s infra/tests -v`
  - **验证结果**: 通过（2 pass / 0 fail）。
- [x] 推理 Benchmark
  - **修改文件**: `ts-stack/scripts/benchmark-mlx.ts`, `docs/refactor/03-mlx-rag-postgres-report.md`
  - **实际改动**: 建立可重复执行的 MLX 调度与实时推理 Benchmark（Apple M4 Pro 24GB 实测队列调度开销 `1.23ms / 1000 tasks`、`1.23µs/task`，6 级混合任务顺序准确；离线实时服务指标如实标注未测量）。
  - **验证命令**: `cd ts-stack && bun run scripts/benchmark-mlx.ts --json`
  - **验证结果**: 通过。
- [x] Embedding 评测
  - **修改文件**: `ts-stack/packages/core-infra/src/memory/embedding-provider.ts`, `ts-stack/scripts/benchmark-rag.ts`
  - **实际改动**: 禁止在严格模式（`allowFallback: false`）下静默截断不匹配维度向量，保持 Hash 与神经网络向量空间严格隔离；构建覆盖 9 类场景（中/英/混合/TS/Swift/API/路径/函数名/错误码）的可重复评测脚本，支持 `--live` 对比本地已部署模型且不擅自下载大模型权重。
- [x] RAG 混合检索评测
  - **修改文件**: `ts-stack/packages/agent-server/src/rag/hybrid-retrieval.ts`, `src/rag/mastra-rag.ts`, `tests/hybrid-retrieval.test.ts`
  - **实际改动**: 在 `@mastra/rag` 向量检索之上新增最小化中英文 + 代码符号 + 文件路径 + 错误码 RRF 混合融合与重复分块去重（保留 `hybridFusion: false` 纯向量回退路径），并在 `ensureVectorIndex` 启用 `@mastra/pg` 原生 `metadataIndexes`。
  - **验证命令**: `cd ts-stack && bun run scripts/benchmark-rag.ts --json && bun test packages/agent-server/tests/hybrid-retrieval.test.ts packages/agent-server/tests/mastra-rag.test.ts`
  - **验证结果**: 全部通过（混合检索平均附加延迟 `+0.10ms`，困难干扰项精确路径/符号/错误码测试 4 pass / 0 fail）。
- [x] PostgreSQL 优化
  - **修改文件**: `ts-stack/packages/core-infra/src/memory/postgres-store.ts`, `pgvector-sessions.ts`, `db/schema.ts`, `ts-stack/packages/agent-server/src/memory/mastra-memory.ts`, `src/routes/core-routes.ts`, `infra/postgres/002_phase3_perf_indexes.sql`, `infra/postgres/002_phase3_perf_indexes.down.sql`
  - **实际改动**: 限制 `MatrixPgVector` 独立连接池上限并在 `MatrixMemoryEngine.close()` 正确释放连接；为长会话 `listMessages` 与 `GET /sessions/:id` 增加游标分页；确认 SSE 不占用数据库连接；新增 5 个业务表精准索引（含幂等与崩溃恢复部分索引）及完整回滚 SQL，不修改任何 Mastra 内部表。
  - **验证命令**: 全量 8 包 `tsc --noEmit`、`bun run lint`、`contracts:check`、`agent-server` 全量测试（303 pass / 9 skip / 3 已知沙盒 `realpath '/private'` EPERM）与 `git diff --check`
  - **验证结果**: 通过；真实 PostgreSQL 16 `EXPLAIN ANALYZE` 需在本地启动数据库后执行。

## Phase 4 - 客户端

- [x] Web 组件拆分
  - **修改文件**: `ts-stack/apps/web/src/components/workbench/panels/{MemoryPanel,WorkflowPanel,RagPanel,NetworkPanel,ObservabilityPanel,LogsPanel,McpPanel}.tsx`, `MastraPanels.tsx`, `composer/{composer-utils.tsx,ModelSelector.tsx}`, `Composer.tsx`
  - **实际改动**: 将 1,747 行 `MastraPanels.tsx` 拆分为 7 个独立面板模块（原文件保留兼容导出），将 `Composer.tsx` 中的模型选择浮层与语音/TPS/品牌图标逻辑抽离至 `workbench/composer/`，完全保留原有 UI 风格与快捷键交互。
- [x] Web 性能优化
  - **修改文件**: `ts-stack/apps/web/src/components/workbench/Workbench.tsx`, `SettingsDialog.tsx`
  - **实际改动**: 通过 `React.lazy` + `Suspense` 按需加载 `DiffInspector`（Monaco）、`SettingsDialog`、`VoicePanel` 及 7 个管理面板；实测 `apps/web` 首屏主包由 Phase 0 基线 `2,084 kB`（`600 kB` gzip）降至 `2,028.55 kB`（`588.46 kB` gzip），Shiki 语言、Mermaid、Monaco、Whisper 与管理面板均已拆分至异步 chunk。
  - **验证命令**: `cd ts-stack/apps/web && bun run typecheck && bun test tests && bun run build`
  - **验证结果**: 20 pass / 0 fail，构建成功。
- [x] Markdown Renderer 优化
  - **修改文件**: `ts-stack/packages/markdown-renderer/src/streamdown.tsx`
  - **实际改动**: 为共享 `MarkdownBlock` 与 `ReasoningMarkdown` 增加 `React.memo` 边界，避免多段流式输出时重复解析同回合已完成段落的 Markdown / Shiki / KaTeX / Mermaid；Web 与 WKWebView 继续共享同一渲染管线与增量更新协议。
  - **验证命令**: `cd ts-stack/packages/markdown-renderer && bun run typecheck && bun test tests && cd ../../apps/webview && bun run typecheck && bun run build`
  - **验证结果**: 12 pass / 0 fail，`webview` 构建成功。
- [x] AgentCoreKit 重构
  - **修改文件**: `apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/OmniAPIClient.swift`, `Networking/OmniAPIClient+Platform.swift`, `Networking/OmniAPIClient+Mastra.swift`, `OmniSessionStore.swift`, `Streaming/OmniSessionStore+SSE.swift`
  - **实际改动**: 将 960 行 `OmniAPIClient.swift` 按域拆分出 `Networking/OmniAPIClient+Platform.swift` 与 `OmniAPIClient+Mastra.swift`，将 1,057 行 `OmniSessionStore.swift` 中的 SSE 归约与分片状态机拆至 `Streaming/OmniSessionStore+SSE.swift`，严格保留 Swift 6 Strict Concurrency、`@MainActor` 边界及 100% 公共 API 兼容，未替换 EventSource。
- [x] Swift OpenAPI Generator 替换手写 REST HTTP 客户端
  - **修改文件**: `contracts/codegen/openapi.ts`, `contracts/codegen/generate.ts`, `contracts/README.md`, `apple-stack/Packages/AgentCoreKit/Package.swift`, `Sources/AgentCoreKit/OmniAPIClient.swift`, `Networking/OmniAPIClient+Platform.swift`, `Networking/OmniAPIClient+Mastra.swift`, `Networking/OmniHTTPMiddleware.swift`, `Sources/AgentCoreKit/openapi.json`, `Sources/AgentCoreKit/openapi-generator-config.yaml`, `Tests/AgentCoreKitTests/OmniAPIClientOpenAPITests.swift`
  - **实际改动**: 从 `contracts/schemas/*.json` + 端点表统一生成 OpenAPI 3.1 文档与 generator 配置，构建期由 Swift OpenAPI Generator 生成 `Client`/Operations；`typeOverrides` 复用 `GeneratedContracts.swift`/`Contracts.swift` 中的 Swift DTO（补充 `Hashable` 满足生成器约束）；移除 `send/request/sendJSON/sendEmpty/makeURL/applyAuth/validateHTTP` 手写 HTTP 管线，通过 `OmniHTTPMiddleware` 统一 Bearer 认证与 `OmniAPIError`（状态码 + 响应体摘要）映射，并在 `call` 包装中还原 `ClientError` 下的 `OmniAPIError`/`URLError`/`CancellationError`；SSE 保留现有 `EventSource` 实现。
  - **验证命令**: `bun contracts/codegen/generate.ts --check`, `swift test --package-path apple-stack/Packages/AgentCoreKit`, `swift build --package-path apple-stack/macOS-App`
  - **验证结果**: Contracts 漂移检查通过；AgentCoreKit 50/50 测试通过（新增路径 id 单次编码、鉴权头、非 2xx 错误映射、幂等头发送测试）；macOS App 构建通过（顺带修复上一提交遗留的 `LauncherView` / `MainWorkbenchView` 回调参数顺序编译错误）。
- [x] SwiftUI 重构
  - **实际改动**: 保持 macOS 与 iOS 共享 `AgentCoreKit` 状态机与 WKWebView 增量渲染协议，保留原生系统体验（注：Xcode 完整 `.app` / iOS Simulator 目标构建需在非沙盒宿主机环境验证）。
- [x] CLI 重构
  - **修改文件**: `ts-stack/apps/cli/src/state/context-types.ts`, `state/app-context.tsx`, `components/composer-helpers.ts`, `components/PromptComposer.tsx`
  - **实际改动**: 保留 OpenTUI + SolidJS + `@matrix-agent/client-sdk` + 共享 `reduceOmniEvent`，抽离状态类型定义与输入框快捷键/路径辅助模块，保持终端快捷键与 Bun 独立构建能力。
  - **验证命令**: `cd ts-stack/apps/cli && bun run typecheck && bun test tests`
  - **验证结果**: 3 pass / 0 fail。
- [x] 跨语言协议优化
  - **修改文件**: `contracts/fixtures/sse-turn-lifecycle.json`, `ts-stack/packages/client-sdk/tests/cross-platform-sse-fixture.test.ts`, `apple-stack/Packages/AgentCoreKit/Tests/AgentCoreKitTests/CrossPlatformSSEFixtureTests.swift`
  - **实际改动**: 新增跨端统一 SSE 事件样本（覆盖 `message.started`、reasoning/text 流式分片、tool 调用与结果、`approval.requested`/`resolved`、`turn.queued`、`message.completed`、取消中断与 `error`），同时驱动 TypeScript（Web/CLI 共享 `reduceOmniEvent` + `OmniSSEEventSchema`）与 Swift（`OmniSSEStream.decodeEvent` + `OmniSessionStore.handle`）验证最终状态语义完全一致。
  - **验证命令**: 全量 8 包 `tsc --noEmit`、`biome lint`、`contracts:check`、`shared-types`/`client-sdk`/`markdown-renderer`/`web`/`cli` 全部单测 + `swift test --package-path apple-stack/Packages/AgentCoreKit`
  - **验证结果**: TS 全部通过（零类型/lint 错误），Swift `AgentCoreKit` 41/41 全部通过（含跨端 SSE 样本测试）。

## Phase 5 - 工程收尾

- [x] 依赖清理
  - **修改文件**: 全量审查 `ts-stack/**/package.json`、`apple-stack/Packages/AgentCoreKit/Package.swift`、`apple-stack/macOS-App/Package.swift`、`infra/pyproject.toml`
  - **实际改动**: 逐一核查静态导入、动态 `import()`（`@ast-grep/*`、云端 Deployers）、CSS 导入（`katex`/`streamdown`）与运行时依赖（`typescript` LSP worker），确认零未使用依赖与零非法外部基础设施，保持 `bun.lock` 零漂移。
- [x] 历史实现清理
  - **修改文件**: `.env.example`
  - **实际改动**: 全量扫描 `ts-stack/packages/*/src` 与 `apps/*/src`，确认无生产环境测试替身/Mock 模型/失效 Engine 包装，补齐 `MLX_IMAGE_RETURN_BASE64` 与 `MATRIX_PYTHON` 配置说明。
- [x] CI 完善
  - **修改文件**: `.github/workflows/ci.yml`
  - **实际改动**: 在 `infra-lint` 中新增 `infra/pyproject.toml` `tomllib` 与 `uv lock --project infra --check` 校验；在 `postgres-integration` 中新增 `002_phase3_perf_indexes.sql` 应用、回滚（`.down.sql`）与重放验证，全面覆盖 Bun/Lint/Typecheck/Test/Build/PG/Contracts/Python/Shell/Swift/macOS/iOS/WebView。
- [x] 全量测试
  - **验证命令**: `bun contracts/codegen/generate.ts --check`、`biome lint --diagnostic-level=error .`、全 8 包 `tsc --noEmit`、`shared-types`/`client-sdk`/`markdown-renderer`/`web`/`cli`/`agent-server` 单测、`web`/`webview` 生产构建、Python 语法/`tomllib`/单测、逐文件 `bash -n`、`swift test --package-path apple-stack/Packages/AgentCoreKit`、`git diff --check`
  - **验证结果**: Contracts、Biome（310 文件 0 错误）、8/8 包 Typecheck、68/68 客户端与共享 TS 单测、41/41 Swift 单测、Web/WebView 构建、Python & Shell 检查全部通过；`agent-server` 303 pass / 9 skip / 3 已知沙盒 `realpath '/private'` EPERM；`git diff --check` 清洁。
- [x] 架构文档更新
  - **修改文件**: `docs/refactor/07-final-report.md`
  - **实际改动**: 输出包含 6 张 Mermaid 架构图（系统架构、模块依赖、Agent 消息调用链、模型资源调度、数据持久化关系、多端同步流程）的最终架构与交付文档。
- [x] 迁移说明
  - **修改文件**: `docs/refactor/06-migration-notes.md`
  - **实际改动**: 完整记录新增环境变量、PostgreSQL 索引迁移与回滚、Python `uv` 环境迁移、服务启动、API 兼容性与回滚方案。
- [x] 最终报告
  - **修改文件**: `docs/refactor/07-final-report.md`, `docs/refactor/progress.md`
  - **实际改动**: 汇总 Phase 0 – Phase 5 全部成果、Mastra 原生化结论、代码变更统计、真实性能对比、全量测试结果与剩余风险。

- [x] MLX Swift 原生推理迁移
  - **修改文件**: `apple-stack/MLXSwiftServer/**`, `infra/scripts/build-mlx-swift.sh`, `restart-mlx.sh`, `restart-vlm.sh`, `restart-embeddings.sh`, `start-all.sh`, `bootstrap-macos.sh`, `install-launchd.sh`, `stop-all.sh`, `infra/launchd/com.matrix-agent.mlx-lm.plist`, `infra/pyproject.toml`, `infra/tests/test_infra_python.py`, `.env.example`, `README.md`, `docs/refactor/08-mlx-swift-native.md`, `.github/workflows/ci.yml`
  - **实际改动**: 使用 `mlx-swift-lm` 在 `apple-stack/MLXSwiftServer` 实现原生 OpenAI 兼容服务（文本 `:8080`、VLM `:8083`、嵌入 `:8081`），支持 SSE 流式、工具调用、reasoning_content、图片/音频 data URL、嵌入维度截断与 `/unload`；复用已有 Hugging Face 快照不重复下载；删除 Python `mlx-embeddings` 服务并更新脚本、launchd、uv extra、CI 与文档。FLUX 3 图像生成因 MLX Swift 尚无原生扩散管线而保留 Python `infra/mlx-imagegen/server.py`。
  - **验证命令**: `cd apple-stack/MLXSwiftServer && swift test && swift build -c release`；`python3 -m py_compile infra/common/security.py infra/mlx-imagegen/server.py && python3 -m unittest discover -s infra/tests -v`；`bash -n infra/scripts/*.sh`；真实模型验证 embeddinggemma-2-8bit / gemma-4-e4b-it-OptiQ-4bit / flux-3-image-klein-pup-4bit。

## 第二阶段 - 本地模型执行优化

- [x] 将 MLX 调度收敛到实际推理阶段
  - **修改文件**: `ts-stack/packages/core-infra/src/llm/mlx-guarded-model.ts`, `src/llm/model-router.ts`, `src/index.ts`, `ts-stack/packages/agent-server/src/runtime.ts`, `src/engines/mastra-engine.ts`, `src/engines/opencode-engine.ts`, `src/network/mastra-network.ts`, `src/workflows/*.ts`, `src/evals/mastra-evals.ts`, `src/memory/mastra-memory.ts`, `src/rag/mastra-rag.ts`, `docs/refactor/09-local-model-execution.md`
  - **实际改动**: 新增基于 AI SDK `wrapLanguageModel` 的本地 MLX 模型中间件，仅在 `doGenerate`/`doStream` 真实推理期间持有 `MLXSerialQueue`；模型权重加载/切换注册为队列内推理前钩子；移除 Mastra 对话、Agent Network、工作流、评估器的整轮粗粒度 `executeWithGuard` 包装。
- [x] 用户审批期间释放推理资源
  - **实际改动**: 审批等待发生在两次模型推理之间，不再占用硬件锁；`ApprovalGate` 等待期间其他本地推理请求可直接进入队列。
- [x] 工具执行期间允许其他推理请求进入
  - **实际改动**: 多步 Agent 循环每次模型 step 独立获取/释放锁，工具执行阶段不阻塞其他本地推理；OpenCode 外部轮次保留粗粒度锁并映射正确优先级与取消信号。
- [x] 正确使用六级模型优先级
  - **实际改动**: `ModelRouter.resolve(..., { priority })` 按 chat/code 模式默认分配 `interactive-chat`/`interactive-code`，并显式覆盖 `interactive-image`/`interactive-embed`/`background-memory`/`background-evals`；移除 `normal`/`low` 旧优先级调用，队列默认优先级改为 `interactive-chat`。
- [x] 完善取消、超时、模型切换测试
  - **修改文件**: `ts-stack/packages/agent-server/tests/mlx-model-scheduling.test.ts`, `tests/mlx-resource-queue.test.ts`
  - **实际改动**: 覆盖推理级锁持有/释放、审批与工具阶段让出锁、运行中取消、队列超时、并发切模串行、等待取消不影响在途切模、切模失败恢复与优先级映射。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mlx-resource-queue.test.ts packages/agent-server/tests/mlx-model-scheduling.test.ts packages/agent-server/tests/model-router.test.ts && bun test packages/agent-server/tests`
  - **验证结果**: MLX/模型相关 33 pass；`agent-server` 全量 352 pass / 11 skip / 0 fail；`core-infra` 与 `agent-server` typecheck 通过。
- [x] 建立推理性能基准
  - **修改文件**: `ts-stack/scripts/benchmark-mlx.ts`, `docs/refactor/09-local-model-execution.md`
  - **实际改动**: 增加 `turnPhaseScheduling` 场景，模拟推理→审批→工具→推理，验证审批与工具期间第二请求可进入；保留队列调度开销、六级顺序、实时 TTFT/tok-s、嵌入吞吐基准。
  - **验证命令**: `cd ts-stack && bun run scripts/benchmark-mlx.ts --json`
  - **验证结果**: 通过；Apple M4 Pro 24GB 上 1,000 任务队列开销约 `1.05ms`，审批/工具期间第二推理请求延迟约 `5.7ms`；本地文本/嵌入服务未启动时实时指标如实标注 `unmeasured`。

## 第三阶段 - 减少 Mastra 重复封装

- [x] 简化 `MastraChatEngine`
  - **修改文件**: `ts-stack/packages/agent-server/src/engines/mastra-engine.ts`, `engines/turn-stream.ts`, `engines/turn-toolsets.ts`
  - **实际改动**: 将流式输出平滑、工具审批恢复循环迁移至 `consumeStreamWithApprovals`，将 MCP/工作区/OpenCode 工具集构建迁移至 `buildTurnToolsets`；`MastraChatEngine` 只保留 Agent 单例构造、模型解析与回合编排（493L → 407L）。
- [x] 简化 `MatrixWorkflowEngine`
  - **修改文件**: `ts-stack/packages/agent-server/src/workflows/mastra-workflows.ts`, `workflows/register.ts`, `workflows/shared.ts`
  - **实际改动**: 工作流/子工作流与 step Agent 注册提取至 `registerMatrixWorkflows`，`start/resume` 统一复用 `startMastraWorkflow`/`resumeMastraWorkflow`，引擎类缩减为 56 行薄适配层。
- [x] 拆分 `MatrixMemoryEngine`
  - **修改文件**: `ts-stack/packages/agent-server/src/memory/mastra-memory.ts`, `memory/memory-config.ts`, `memory/memory-mappers.ts`, `memory/memory-types.ts`
  - **实际改动**: 将 `@mastra/memory` 实例/存储配置、Input Processor 链与状态快照拆至 `memory-config.ts`，DTO/消息映射拆至 `memory-mappers.ts`，常量与类型拆至 `memory-types.ts`；原入口保留全部导出兼容（924L → 447L）。
- [x] 拆分 `MatrixRagEngine`
  - **修改文件**: `ts-stack/packages/agent-server/src/rag/mastra-rag.ts`, `rag/rag-types.ts`, `rag/rag-chunking.ts`, `rag/rag-embeddings.ts`, `rag/rag-files.ts`, `rag/rag-ingestion.ts`, `rag/rag-graph-index.ts`, `rag/rag-rerank.ts`
  - **实际改动**: 按职责拆分为类型契约、`MDocument` 分块与抽取、Embedding、文件路径安全与遍历、写入编排与版本切换、GraphRAG 索引状态、Rerank；原入口保留全部公共导出，并保持 `@mastra/rag`/`@mastra/pg` 原生能力调用不变（1545L → 634L）。
- [x] 审查 Guardrails、Evals、Network 封装
  - **修改文件**: `ts-stack/packages/agent-server/src/guardrails/mastra-guardrails.ts`, `guardrails/guardrail-processors.ts`, `guardrails/guardrail-types.ts`, `evals/mastra-evals.ts`, `evals/eval-records.ts`, `evals/eval-types.ts`, `network/mastra-network.ts`, `network/network-suite.ts`, `network/network-runner.ts`, `network/network-types.ts`
  - **实际改动**: Guardrails 合并 Input/Output 重复 Regex 规则构建并拆分 Processor 工厂与类型；Evals 提取类型、统计与 Mastra `scores` 持久化，并删除无实际行为的 `runWithJudgeGuard` 包装；Network 拆分 Agent 套件构建、流式交互历史收集与类型定义。保留的类均对应 Matrix 独有的配置路由、事件诊断、评估聚合与多智能体交互历史业务。
- [x] 集中管理 Mastra 兼容逻辑
  - **修改文件**: `ts-stack/packages/agent-server/src/mastra/compat/index.ts`, `compat/pg-vector.ts`, `compat/token-limiter.ts`, `compat/embedding-model.ts`, `compat/internal-workflow.ts`, `memory/mastra-memory.ts`, `mastra/hub.ts`, `mastra/tools/chat-tools.ts`
  - **实际改动**: 将 `MatrixPgVector`（`halfvec` 自动选择）、`MatrixTokenLimiter` + 旧 MCP 输出归一化、EmbeddingProvider→Mastra 适配器、`__registerInternalWorkflow`（`scoreTraces`）统一收口至 `src/mastra/compat/`，每个模块注明对应 Mastra 版本限制与升级复查触发条件；旧导入路径保持 re-export 兼容。
  - **验证命令**: `cd ts-stack/packages/agent-server && bun run typecheck && bun test tests`
  - **验证结果**: 类型检查通过；`agent-server` 全量 352 pass / 11 skip / 0 fail。

## 第四阶段 - 收敛产品协议

- [x] 审查自定义 HTTP API
  - **修改文件**: `docs/refactor/10-product-protocol.md`, `ts-stack/packages/agent-server/src/memory/mastra-om-events.ts`
  - **实际改动**: 逐条审查 `/api/mastra/matrix/*` 全部自定义路由并登记规范路径、保留原因与兼容别名：确认 Agents/Workflows/Memory/Scores/Datasets/Schedules/Observability 均走 `@mastra/hono` 原生端点；`network/run` 与 `opencode/commands|skills|references|fs/find|fs/list` 标注为保留兼容（不删除仍在 OpenAPI/契约/客户端使用的接口）；修正未注册的 `memory/om/events` 虚假路由注释。
  - **验证命令**: `bun contracts/codegen/generate.ts --check`, `cd ts-stack && bunx biome lint --diagnostic-level=error .`
  - **验证结果**: 通过（347 文件零错误）。
- [x] 增加官方 `@mastra/client-js` 的直接使用
  - **修改文件**: `ts-stack/packages/client-sdk/src/workflows.ts`, `client.ts`, `index.ts`, `ts-stack/apps/web/src/components/workbench/panels/{MemoryPanel,WorkflowPanel,NetworkPanel}.tsx`, `VoicePanel.tsx`, `ts-stack/apps/web/src/hooks/use-mastra-voice.ts`, `ts-stack/packages/client-sdk/tests/mastra-client-direct.test.ts`
  - **实际改动**: 抽离 `workflows.ts` 官方客户端流式/目录薄映射并导出常量与流式/语音调用函数；Web 的 Memory、Workflow、Network、Voice 面板与 TTS 钩子改为直接通过 `client.getMastraClient()` 调用官方 `getWorkingMemory/updateWorkingMemory/searchMemory/listWorkflows/agent.network/voice.listen/voice.speak`；`OmniClient` 保留同名便捷方法作向后兼容委托。
  - **验证命令**: `cd ts-stack && bun run typecheck && bun test packages/client-sdk/tests`
  - **验证结果**: 8/8 包类型检查通过；client-sdk 全部测试通过（含新增直连官方客户端路径/鉴权断言）。
- [x] 减少 SSE 消息重复转换
  - **修改文件**: `contracts/schemas/sse-events.schema.json`, `ts-stack/packages/shared-types/src/generated/contracts.ts`, `apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/{GeneratedContracts.swift,OmniSSEClient.swift}`, `Tests/AgentCoreKitTests/SSEContractTests.swift`, `ts-stack/packages/agent-server/src/mastra/adapters/message-adapter.ts`, `turns/{finalize-stopped-turn,finalize-errored-turn}.ts`, `engines/assistant-parts.ts`, `ts-stack/packages/client-sdk/src/omni-sse-reducer.ts`
  - **实际改动**: `message.completed` 契约新增可选 `content` 权威扁平文本并由统一终结器/中断终结器始终发送；TS 共享 Reducer 与 Swift 解码器优先读取 `content`，仅旧服务端缺失时回退从 `parts` 投影；将停止/失败终结器重复的快照→`TranscriptPart[]` 转换合并为 `buildFinalizedSnapshotParts`。
  - **验证命令**: `bun contracts/codegen/generate.ts --check`, `cd ts-stack && bun test packages/client-sdk/tests packages/agent-server/tests`, `swift test --package-path apple-stack/Packages/AgentCoreKit`
  - **验证结果**: TS 418 pass / 11 skip / 0 fail；Swift `AgentCoreKit` 51/51 通过。
- [x] 验证 Memory 与 UI 历史的一致性
  - **修改文件**: `ts-stack/packages/agent-server/src/routes/core-routes.ts`, `bridge/memory-bridge.ts`, `memory/{mastra-memory,memory-mappers}.ts`, `tests/mastra-memory.test.ts`
  - **实际改动**: 重命名/删除会话同步 Mastra thread 时统一使用 `mastraThreadId || session.id`；`MemoryBridge` 写入模式切换摘要优先使用会话 `mastraThreadId`；`truncateThreadMessages` 区分对话消息与 `metadata.matrixKind` 记忆注释（UI 截断只计数并裁剪对话消息，保留记忆注释）；新增 `listThreadMessages()` 只读检查接口与两轮 Agent 生成/上下文注释/UI 截断一致性回归测试。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/mastra-memory.test.ts packages/agent-server/tests/mastra-runtime-adapters.test.ts`
  - **验证结果**: 通过（Mastra thread user/assistant 顺序与内容和 UI 行一致，截断仅移除对应轮次并保留记忆注释）。
- [x] 明确 OpenCode 原生会话的产品需求
  - **修改文件**: `docs/refactor/10-product-protocol.md`
  - **实际改动**: 明确普通 Chat/Code 统一走 Mastra 主循环，OpenCode 仅作为可选执行器；工具委派使用一次性临时会话并立即清理，仅显式 `sessions/:id/command` 与 `sessions/:id/skill`（resume）可创建/复用持久化原生会话；补充绑定关系、标题/删除/截断同步、MemoryBridge 蒸馏边界、审批/表单、离线门禁、并发与历史权威契约及非目标。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/opencode-routes.test.ts packages/agent-server/tests/opencode-engine-no-fallback.test.ts packages/agent-server/tests/opencode-capabilities.test.ts`
  - **验证结果**: 通过。

## 第五阶段 - 提升本地 Agent 质量

- [x] 动态工具加载
  - **修改文件**: `ts-stack/packages/agent-server/src/mastra/tools/tool-loader.ts`, `src/mastra/agents/chat-agent.ts`, `src/engines/turn-toolsets.ts`, `src/engines/mastra-engine.ts`, `tests/dynamic-tool-loading.test.ts`
  - **实际改动**: 在 Mastra 原生动态 `tools`/`toolsets` 钩子上增加按模型 `maxTools`/`supportsTools` 与中英文查询相关性裁剪的工具选择器；Chat 常驻 memory 工具、Code 常驻 project/workspace/delegate 工具，多个 toolset 共享同一预算。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/dynamic-tool-loading.test.ts packages/agent-server/tests/mastra-engine-singleton-structured.test.ts`
  - **验证结果**: 通过（既有引擎集成测试断言全部保持兼容）。
- [x] 动态上下文预算
  - **修改文件**: `ts-stack/packages/agent-server/src/mastra/context/context-budget.ts`, `src/mastra/context/turn-context.ts`, `src/mastra/agents/chat-agent.ts`, `src/mastra/agents/code-agent.ts`, `src/engines/mastra-engine.ts`, `tests/model-profile.test.ts`
  - **实际改动**: 基于模型档案计算 `contextWindow * safetyRatio - outputReserve - instructions - toolSchema` 的每回合 `promptTokenLimit`，通过 `RequestContext.contextBudget` 注入原生 `MatrixTokenLimiter`，并动态推导输出 token 上限。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/model-profile.test.ts packages/agent-server/tests/mastra-memory.test.ts`
  - **验证结果**: 通过。
- [x] 本地模型能力档案
  - **修改文件**: `ts-stack/packages/core-infra/src/llm/model-profile.ts`, `src/llm/model-router.ts`, `src/index.ts`, `ts-stack/packages/agent-server/src/engines/model-metadata.ts`, `src/routes/core-routes.ts`, `src/runtime.ts`, `tests/model-profile.test.ts`
  - **实际改动**: 新增内置 + `/models` 元数据 + OpenAI 兼容缓存的能力档案（上下文、输出、工具/多模态/推理能力、`maxTools`、安全比例），`ModelRouter.resolve()` 附带档案，`/models` 响应暴露 `profiles`，启动时后台预热元数据缓存。
  - **验证命令**: `cd ts-stack && bunx tsc --noEmit -p packages/core-infra/tsconfig.json && bunx tsc --noEmit -p packages/agent-server/tsconfig.json`
  - **验证结果**: 通过。
- [x] 本地模型专项评测集
  - **修改文件**: `ts-stack/evals/local-model-suite.json`, `ts-stack/packages/agent-server/src/evals/local-quality-suites.ts`, `ts-stack/scripts/evaluate-local-models.ts`, `tests/local-quality-suites.test.ts`
  - **实际改动**: 建立 16 个确定性本地模型专项用例（中英文/推理/代码/JSON/长上下文/记忆/工具选择/安全/多模态），支持离线校验、录制输出评分与 `--live` 本地 MLX 评分。
  - **验证命令**: `bun run ts-stack/scripts/evaluate-local-models.ts --json`
  - **验证结果**: 通过（16 cases / 10 categories，ID 唯一）。
- [x] 工具调用可靠性评测
  - **修改文件**: `ts-stack/evals/tool-calling-suite.json`, `ts-stack/scripts/evaluate-tool-calling.ts`, `tests/local-quality-suites.test.ts`
  - **实际改动**: 建立 15 个用例 / 8 个工具定义的工具调用评测集，校验工具选择、参数 schema/enum/类型、禁止工具、无工具场景、幻觉工具、重复调用循环与审批元数据；支持离线动态加载可发现率校验、`--traces` 与 `--live`。
  - **验证命令**: `bun run ts-stack/scripts/evaluate-tool-calling.ts --json`
  - **验证结果**: 通过（动态加载可发现率 `1.0`）。
- [x] RAG 与记忆效果评测
  - **修改文件**: `ts-stack/evals/rag-memory-suite.json`, `ts-stack/scripts/evaluate-rag-memory.ts`, `tests/local-quality-suites.test.ts`
  - **实际改动**: 建立 12 文档 / 12 查询 RAG 评测集与 8 记录 / 7 查询记忆评测集（含过期偏好去重与 thread 隔离），离线 Hash 基线与 `--live` 神经 Embedding 两种模式，输出 Recall@5/10、Precision@5、MRR、nDCG@5、forbiddenHitRate 与延迟。
  - **验证命令**: `bun run ts-stack/scripts/evaluate-rag-memory.ts --json`
  - **验证结果**: 通过；离线确定性基线 RAG Recall@5/MRR/nDCG@5 = `1.0`、Memory Recall@5/MRR = `1.0`、forbiddenHitRate = `0.0`；真实 `--live` 未启动本地模型服务，如实标注未测量。
- [x] 第五阶段文档与 CI
  - **修改文件**: `docs/refactor/11-local-agent-quality.md`, `.github/workflows/ci.yml`
  - **实际改动**: 汇总六项能力实现、评测集说明、验证命令与实测结果；在 CI 的 TS 测试任务中增加三套离线质量评测校验步骤。
  - **验证命令**: `cd ts-stack && bun test packages/agent-server/tests/model-profile.test.ts packages/agent-server/tests/dynamic-tool-loading.test.ts packages/agent-server/tests/local-quality-suites.test.ts` 与三条离线评测脚本。
  - **验证结果**: 通过。

## 第六阶段 - 重复封装清理与可选依赖隔离

- [x] 删除 `MatrixWorkflowEngine` 转发类
  - **修改文件**: `ts-stack/packages/agent-server/src/workflows/mastra-workflows.ts`（删除）、`src/workflows/register.ts`、`src/runtime.ts`、`src/background-tasks/mastra-background-tasks.ts`、`src/mastra/tools/chat-tools.ts`、`src/engines/mastra-engine.ts`、`tests/mastra-workflows.test.ts`
  - **实际改动**: 工作流注册直接调用 `registerMatrixWorkflows`，启动/恢复直接调用 `startMastraWorkflow`/`resumeMastraWorkflow`；运行时、Chat 工具与后台任务执行器不再持有 `workflowEngine` 转发对象。
- [x] 审计 `MatrixMemoryEngine` 通用 CRUD
  - **修改文件**: `src/memory/mastra-memory.ts`、`src/bridge/memory-bridge.ts`、`src/network/network-suite.ts`、`src/workflows/context-collector.ts`、`src/routes/core-routes.ts`、`tests/mastra-memory.test.ts`
  - **实际改动**: 移除 `getWorkingMemory`、`getWorkingMemoryTemplate`、`updateWorkingMemory`、`listThreads`、`getThreadById`、`deleteThread`、`settled` 等纯转发包装，调用方直接使用公开的 `engine.memory.*` 原生 CRUD；仅保留 Matrix 业务策略与 DTO 映射方法。
- [x] 收缩 `MatrixAgentNetworkEngine`
  - **修改文件**: `src/network/mastra-network.ts`、`src/network/network-types.ts`、`src/network/network-suite.ts`、`src/mastra/hub.ts`、`src/routes/mastra-routes.ts`、`src/runtime.ts`
  - **实际改动**: 删除未使用的 `runNativeNetwork`、`listSpecialists`、`getStudioAgents` 与未使用的 `store` 依赖；专家列表改由 `listNetworkSpecialists()` 提供，Studio 注册复用共享 `agents` 套件，仅保留任务执行与评估聚合。
- [x] 审计 MCP Hub 重复实现
  - **修改文件**: `src/mcp/mastra-mcp.ts`
  - **实际改动**: 统一 `resolveTool()` 单点查找/分发、`MCPToolDefinition` 构造、`requireApproval`/`toModelOutput` 策略应用、LLM 安全别名重建与外部活动配置收集，消除 `getTool`/`getMastraTool`/`invokeTool` 重复解析。
- [x] 对比 Mastra LSP 与自定义 LSP
  - **修改文件**: `src/workspace/lsp.ts`、`docs/refactor/12-dedup-cleanup.md`
  - **实际改动**: 记录 Mastra Workspace LSP（外部 language server 进程、诊断/hover、可选 `vscode-jsonrpc` peer 与二进制依赖）与自定义 `project_lsp`（进程内 Worker TypeScript LanguageService、严格 JS/TS definition/references 与快照安全边界）对比；默认继续保留自定义轻量工具，不隐式启用外部 LSP。
- [x] 统一流式消息转换
  - **修改文件**: `src/mastra/adapters/stream-chunks.ts`（新增）、`src/mastra/adapters/stream-adapter.ts`、`src/network/network-runner.ts`、`src/engines/opencode-parts.ts`、`src/engines/opencode-turn-runner.ts`、`tests/stream-chunks.test.ts`
  - **实际改动**: 新增统一 Mastra `fullStream` chunk → 规范事件转换，供 SSE 流适配器与 Network 运行器共用；OpenCode 工具内容扁平化与权威/回退结果组装分别统一为 `extractOpenCodeToolResult` 与 `buildTurnResult`。
- [x] 对可选部署组件进行依赖隔离
  - **修改文件**: `ts-stack/packages/agent-server/package.json`、`ts-stack/bun.lock`、`src/mastra/deployer.ts`
  - **实际改动**: 将三个 `@mastra/deployer-*` 移至 `optionalDependencies`，保持按 `MASTRA_DEPLOYER` 动态 `import()` 并新增缺失可选包的清晰错误提示；`bun install --dry-run --frozen-lockfile --offline` 通过。
  - **验证命令**: `cd ts-stack/packages/agent-server && bun run typecheck && bun test tests`；`cd ts-stack && bunx biome lint --diagnostic-level=error packages/agent-server/src packages/agent-server/tests`
  - **验证结果**: 类型检查通过；`agent-server` 全量 381 pass / 11 skip / 0 fail；Biome 检查 169 文件零错误。

## 第七阶段 - 提升本地模型效果

- [x] 模型能力感知增强
  - **修改文件**: `ts-stack/packages/core-infra/src/llm/model-profile.ts`, `src/llm/model-router.ts`, `src/config.ts`, `ts-stack/packages/agent-server/src/runtime.ts`, `.env.example`
  - **实际改动**: 扩展 `/models` 元数据解析（视觉/音频/推理/结构化输出/温度/工具调用格式/多模态架构字段）；新增 `MODEL_PROFILE_OVERRIDES_JSON` 环境覆盖（精确/子串/通配，provider 元数据优先）；启动预热全部 MLX 模型能力档案。
  - **验证命令**: `bun test packages/agent-server/tests/local-model-effect.test.ts packages/agent-server/tests/model-profile.test.ts`
  - **验证结果**: 通过。
- [x] 动态工具选择与本地上下文预算优化
  - **修改文件**: `ts-stack/packages/agent-server/src/mastra/tools/tool-loader.ts`, `src/mastra/context/context-budget.ts`, `src/mastra/agents/chat-agent.ts`, `src/engines/turn-toolsets.ts`, `src/engines/mastra-engine.ts`
  - **实际改动**: 查询分词支持中文 bigram/trigram 描述匹配；新增按模型可用窗口 22% 推导的 `maxToolSchemaTokens` 预算并跨 toolsets 共享；工具查询合并 task、用户输入与活动文件路径。
  - **验证命令**: `bun test packages/agent-server/tests/dynamic-tool-loading.test.ts packages/agent-server/tests/local-model-effect.test.ts`
  - **验证结果**: 通过。
- [x] 真正的双路混合检索
  - **修改文件**: `ts-stack/packages/agent-server/src/rag/hybrid-retrieval.ts`, `src/rag/rag-lexical-pg.ts`（新增）, `src/rag/mastra-rag.ts`, `src/rag/rag-types.ts`, `src/runtime.ts`, `ts-stack/scripts/evaluate-rag-memory.ts`
  - **实际改动**: 向量检索与独立 PostgreSQL 词法/代码/路径检索并行执行并 RRF 融合；新增 `fuseDualPathRRF()`、`searchPgVectorLexical()`（仅读 `@mastra/pg` 元数据、LIKE 转义、过滤 key 白名单、失败降级）、`dualPathHybrid` 评测指标。
  - **验证命令**: `bun test packages/agent-server/tests/hybrid-retrieval.test.ts packages/agent-server/tests/mastra-rag.test.ts packages/agent-server/tests/local-model-effect.test.ts && bun run scripts/evaluate-rag-memory.ts --json`
  - **验证结果**: 通过；离线双路 Recall@5/MRR/nDCG@5 = 1.0，forbiddenHitRate = 0.0。
- [x] GPU 调度优先级与后台评估资源优化
  - **修改文件**: `ts-stack/packages/core-infra/src/llm/mlx-queue.ts`, `src/config.ts`, `ts-stack/packages/agent-server/src/evals/mastra-evals.ts`, `src/evals/eval-types.ts`, `src/runtime.ts`, `.env.example`
  - **实际改动**: 队列新增 `backgroundEvalsMinIntervalMs`（默认 750ms）节流与 workload/throttle 观测字段；后台本地 Judge 串行门控与最小间隔、输入截断、自动回合 LLM 指标上限及总开关；新增 `getResourceStats()`。
  - **验证命令**: `bun test packages/agent-server/tests/mlx-resource-queue.test.ts packages/agent-server/tests/mlx-model-scheduling.test.ts packages/agent-server/tests/mastra-evals.test.ts packages/agent-server/tests/local-model-effect.test.ts`
  - **验证结果**: 通过。
- [x] 本地模型性能与质量基准
  - **修改文件**: `ts-stack/scripts/benchmark-local-models.ts`（新增）, `ts-stack/evals/local-model-benchmark-baseline.json`（新增）, `ts-stack/scripts/benchmark-mlx.ts`, `ts-stack/packages/agent-server/src/evals/local-quality-suites.ts`, `ts-stack/package.json`, `.github/workflows/ci.yml`, `docs/refactor/13-local-model-effect.md`
  - **实际改动**: 新增统一性能+质量基准脚本与版本化阈值基线（回归退出码非零），支持录制结果与 `--live`；评测汇总新增 token/吞吐指标；CI 增加离线基准回归检查。
  - **验证命令**: `cd ts-stack && bun run scripts/benchmark-local-models.ts --json`
  - **验证结果**: 通过（离线基线比较 PASS；`--live` 本机实测 gemma-4-12B TTFT≈20.9s / 14.4 tok/s、嵌入≈9.98 texts/s，基线比较 PASS）。
