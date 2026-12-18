# Matrix-AI Mastra First 最终架构审计

- 审计日期：2026-12-17
- 审计范围：`ts-stack` 下全部 workspace `package.json`、`packages/*/src`、`apps/*/src` 及当前已安装依赖
- 审计方法：以实际源码、实际安装版本、类型检查、测试、构建和运行时探测为依据，不依赖历史完成报告
- 审计基线：8 项重构完成后（任务 01–08），并包含本次审计中证据明确的安全修复
- 目录说明：文中源码路径已按后续 `src/mastra/`、`src/opencode/` 与 `core-infra/src/db|embedding|imagegen|llm|security|util` 重组更新；历史任务报告中的旧路径仅保留在 `docs/refactor/` 归档中

## 1. 结论摘要

- 未发现 **P0** 数据安全、权限绕过、数据损坏或核心功能不可用问题。
- 未发现 **P1** 级别的第二个 Agent Loop、第二个 Memory Engine 或第二个 Workflow Engine。
- 发现并修复了以下 **P2** 问题：
  1. `client-sdk` 的 `streamWorkflowRun()` 对同一次启动创建两次 workflow run（两次 `create-run` 请求），已改为复用已创建的 `Run` 句柄。
  2. `client-sdk` 的 `requestJson()` 与 `requestVoid()` 重复实现 fetch、错误响应读取和 `MatrixClientError` 构造，已合并为一个内部请求入口。
  3. `agent-server` 的 `MastraChatEngine` 在每轮解析能力 profile 时可能重复走 `/models` 网络路径；已改为同步读取 `ModelRouter` 共享缓存/保守 profile，并保留无缓存时的本地 fallback。
  4. `core-infra` 中遗留的 `sanitizeConversationHistory()` 已无任何调用方，且属于 `@mastra/memory` 接管前的历史消息清理逻辑，已删除。
  5. `packages/agent-server/package.json` 的 `pg` 仅被测试直接导入，生产源码不直接依赖；已移动到 `devDependencies`（生产路径仍通过 `@matrix-agent/core-infra` 的 `pg` 依赖使用）。
- 未发现完全无用且应当删除的生产依赖；所有列出的依赖都有实际源码用途或明确的可选部署用途。
- 保留了有明确原生缺口和业务价值的 Matrix 适配层，并在代码注释、compat registry 和本报告中记录了保留原因及删除条件。
- 所有 8 个 workspace 类型检查通过；全部 workspace 测试通过（agent-server 469 pass / 14 skip / 0 fail）；构建 3/3 成功；lint 无错误（存在既有 warning/info）。

## 2. 实际依赖版本

以下为审计时从实际安装的 `package.json` 读取的版本（不是仅从声明范围推断）：

| 依赖 | 声明范围（主要位置） | 实际安装版本 | 结论 |
|---|---|---|---|
| `@mastra/core` | agent-server `^1.90.0`，root override `1.90.0` | `1.90.0` | 使用 |
| `@mastra/memory` | `^1.45.0` | `1.45.0` | 使用 |
| `@mastra/pg` | `^1.41.0` | `1.41.0` | 使用 |
| `@mastra/rag` | `^2.8.4` | `2.8.4` | 使用 |
| `@mastra/hono` | `^1.7.32` | `1.7.32` | 使用 |
| `@mastra/client-js` | client-sdk `^1.66.0` | `1.66.0` | 使用 |
| `@mastra/mcp` | `^2.13.1` | `2.13.1` | 使用 |
| `@mastra/evals` | `^1.10.15` | `1.10.15` | 使用 |
| `@mastra/observability` | `^1.25.2` | `1.25.2` | 使用 |
| `@mastra/loggers` | `^1.3.12` | `1.3.12` | 使用 |
| `@mastra/otel-exporter` | `^1.7.0` | `1.7.0` | 条件使用 |
| `@mastra/voice-openai` | `^0.13.6` | `0.13.6` | 使用 |
| `@mastra/voice-openai-realtime` | `^0.14.13` | `0.14.13` | 使用 |
| `@opencode/client` | `2.6.3` | `2.6.3` | 使用 |
| `ai` | agent-server/core-infra `^7.1.10` | `7.1.10` | 使用 |
| `zod` | 多处 `^4.6.7`，root override `4.6.7` | `4.6.7` | 使用 |
| `drizzle-orm` | core-infra `^0.45.4` | `0.45.4` | 使用 |
| `eventsource-parser` | client-sdk `^4.1.3` | `4.1.3` | 使用 |
| `diff` | agent-server `9.0.0` | `9.0.0` | 使用 |
| `@tanstack/react-query` | web `^5.108.7` | `5.108.7` | 使用 |
| `zustand` | web `^5.1.0` | `5.1.0` | 使用 |
| `streamdown` | markdown-renderer/web/webview `2.8.3` | `2.8.3` | 使用 |
| `typescript` | agent-server/root/webview `6.0.3` | `6.0.3` | 使用（agent-server 运行时 Worker + 构建检查） |
| `@ast-grep/napi` | agent-server `0.51.4` | `0.51.4` | 使用 |
| `@ast-grep/lang-swift` | agent-server `0.0.9` | `0.0.9` | 使用 |
| `hono` | agent-server `^4.13.27` | `4.13.27` | 使用 |
| `pg` | core-infra `^8.16.0`；agent-server 仅测试使用 | `8.23.1` | 使用（agent-server 移至 dev） |
| `@mastra/deployer-cloudflare` | agent-server optional `^1.3.4` | `1.3.4` | 可选部署使用 |
| `@mastra/deployer-netlify` | agent-server optional `^1.2.49` | `1.2.49` | 可选部署使用 |
| `@mastra/deployer-vercel` | agent-server optional `^1.2.49` | `1.2.49` | 可选部署使用 |

固定版本说明：root `overrides` 将 `@mastra/core` 固定为 `1.90.0`、`zod` 固定为 `4.6.7`，与实际安装一致。

## 3. 原生能力使用情况

| 依赖 | 项目实际使用 | 主要源码位置 |
|---|---|---|
| `@mastra/core` | `Mastra` 统一运行时、`Agent`、`createCodingAgent`、`createWorkflow`/`createStep`、stream smoothing、processors、tools、request-context、Workspace/Skills、schedules、datasets、background tasks、auth、logger、observability span 类型、scoreTraces 内部 workflow | `mastra/hub.ts`, `mastra/agents/*`, `mastra/workflows/*`, `engines/*`, `mastra/memory/*`, `mastra/workspace/*`, `mastra/mcp/*` |
| `@mastra/memory` | 原生 `Memory`、thread/message 持久化、Working Memory、Semantic Recall、Observational Memory、`summarizeThread()` | `mastra/memory/memory-config.ts`, `mastra/memory/mastra-memory.ts` |
| `@mastra/pg` | 统一 `PostgresStore`（Mastra storage 域）与 `PgVector`（语义回忆/向量存储/RAG）；仅保留最小 `MatrixPgVector` halfvec 自动选择兼容层 | `mastra/memory/memory-config.ts`, `mastra/memory/mastra-memory.ts`, `mastra/compat/pg-vector.ts` |
| `@mastra/rag` | `MDocument` 分块与 LLM metadata extraction、`GraphRAG`、`rerank()`/`rerankWithScorer()`、`createVectorQueryTool()`、`createGraphRAGTool()` | `mastra/rag/rag-chunking.ts`, `mastra/rag/mastra-rag.ts`, `mastra/rag/rag-rerank.ts`, `mastra/rag/rag-graph-index.ts` |
| `@mastra/hono` | 原生 `MastraServer` 挂载到 `/api/mastra` 子应用，提供 agents/memory/workflows/scores/datasets/schedules/observability 等原生路由 | `mastra/studio.ts`, `routes/mastra-routes.ts` |
| `@mastra/client-js` | 官方 `MastraClient`、`MastraClientError`、`RequestContext`、`createTool`，用于 Memory/Workflow/Network/Voice 原生调用 | `client-sdk/src/mastra-client.ts`, `client-sdk/src/client.ts`, `streaming.ts`, `workflows.ts`, `voice.ts` |
| `@mastra/mcp` | 原生 `MCPServer` 托管 Matrix 内置工具、`MCPClient` 管理外部 stdio/HTTP MCP servers、代理挂载到 `new Mastra({ mcpServers })` | `mastra/mcp/mastra-mcp.ts` |
| `@mastra/evals` | prebuilt scorer、`createAgentTestRun`/`createTestMessage`、`runEvals()`（来自 `@mastra/core/evals`）及 Mastra scores 持久化 | `mastra/evals/mastra-evals.ts`, `mastra/scorers/scorers.ts`, `mastra/evals/eval-records.ts` |
| `@mastra/observability` | 原生 `Observability`、`MastraStorageExporter`、`SamplingStrategyType`、`SpanType`，可选 `OtelExporter` | `observability/mastra-observability.ts` |
| `@opencode/client` | `OpenCode.make`、`Service.discover`、session/command/skill/event/fs/form/capability 原生 API，`ClientError`/`isServiceUnavailableError` | `opencode/execution/engine.ts`, `opencode/client/capabilities.ts`, `opencode/session/lifecycle.ts`, `opencode/execution/turn-runner.ts`, `opencode/session/forms.ts` |
| `ai` | `wrapLanguageModel` 包装 MLX 守护模型、`embedMany` 远程 embedding、`UserContent` 类型 | `core-infra/src/llm/mlx-guarded-model.ts`, `embedding/embedding-provider.ts`, `mastra/adapters/message-adapter.ts` |
| `zod` | 请求/配置/schema/contracts 校验（包括生成 contract） | `shared-types/src/generated/contracts.ts`, routes, evals, etc. |
| `drizzle-orm` | Matrix 业务表 `sessions/messages/approval_requests/rag_documents/push_devices` 的类型化查询；共享 `pg.Pool` 避免重复连接 | `core-infra/src/db/*`, `db/*` |
| `eventsource-parser` | Spec-compliant SSE frame 解析（CRLF、multi-line data、注释、id） | `client-sdk/src/sse.ts` |
| `diff` | `createTwoFilesPatch()` 生成 Matrix `code.diff` 事件 | `mastra/workspace/coding-tools.ts` |
| `@tanstack/react-query` | Web 只读面板/列表请求缓存与 mutation 同步 | `apps/web/src/queries/*`, `hooks/*`, panels |
| `zustand` | Web workbench 本地 UI store | `apps/web/src/state/omni-workbench-store.ts` |
| `streamdown` | Markdown/代码/数学/Mermaid 渲染（含 web/webview CSS import） | `packages/markdown-renderer/src/streamdown.tsx`, `apps/web/src/styles.css`, `apps/webview/src/styles.css` |
| `typescript` | 离线 LSP Worker 的 TypeScript LanguageService；其余用于 tsc 类型检查 | `mastra/workspace/lsp-worker.ts` |
| `@ast-grep/napi` / `@ast-grep/lang-swift` | 单文件符号/调用与 Swift 结构分析 | `mastra/workspace/structure.ts` |

## 4. 重复实现清单与分类

| 分类 | 发现 | 证据 | 处理 |
|---|---|---|---|
| P2 重复请求 | `client-sdk/src/workflows.ts` `streamWorkflowRun()` 先 `createRun()`，随后 `executeWorkflowStream()` 又调用 `createRun({ runId })` | 一次启动会发出两次 `POST /workflows/:workflowId/create-run` | 已修复：创建一次 `Run` 并传入，新增单次创建回归测试 |
| P2 重复 HTTP 逻辑 | `client-sdk/src/http.ts` `requestJson()` 与 `requestVoid()` 复制 fetch/错误体处理/错误构造 | 两段几乎相同的请求代码 | 已修复：提取内部 `requestResponse()`，对外保持 API 与错误语义 |
| P2 重复 profile 查询路径 | `MastraChatEngine.resolveCapabilityProfile()` 在缺少 `profile` 时异步调用 `getModelProfile()`，与 `ModelRouter` 已预热的 profile cache 重复 | `ModelRouter.resolve()` 已同步返回 cached/builtin profile；turn 路径不应再触发 `/models` 网络查询 | 已修复：同步使用 `getConfiguredModelProfile()`，无该方法的测试替身保留本地 fallback |
| P2 历史死代码 | `core-infra/src/llm/model-router.ts` `sanitizeConversationHistory()` 无任何调用方 | 全仓搜索仅定义处出现；历史 `@mastra/memory` 接管前的消息清洗 | 已删除（连同无用 `Message` 类型导入） |
| P2 依赖归属 | `agent-server` 的 `pg` 仅被测试直接导入 | `src/` 无 `pg` import；测试 `Pool` import；生产通过 `core-infra` 的 `pg` 使用 | 已移动到 `devDependencies` |
| P3 保留兼容 | `MatrixPgVector`、`MatrixTokenLimiter`、内部 workflow 注册、formatless 消息补齐、context budget 估算 | 当前 `@mastra` 版本原生能力存在明确缺口，见第 7 节 | 保留并记录删除条件 |
| P3 保留业务适配 | `MatrixMemoryEngine`、`MatrixEvalsEngine`、`MatrixGuardrailsEngine`、`MatrixMCPHub`、`MatrixRagEngine`、`MatrixAgentNetworkEngine`、`MatrixVoiceEngine`、`MatrixChatWorkspaceEngine` | 均包含 Matrix 产品语义、DTO 映射、路由/权限/预算或本地模型业务策略，不是纯转发 Mastra SDK | 保留 |
| P3 跨包小工具重复 | `serializePayload()` 在 `client-sdk/src/streaming.ts` 与 `agent-server/src/mastra/network/network-runner.ts` 各有一份 | 一个是浏览器端网络流 reducer，一个是服务端 Agent Network runner；包边界不同 | 保留并记为后续可选共享工具，不影响功能正确性 |
| P3 保留兼容数据 | Matrix `sessions/messages` 与 Mastra `mastra_threads/mastra_messages` 并存，`MemoryBridge` 将 OpenCode 消息镜像为 context note | AGENTS.md 第 14 条明确区分产品表与 Agent Memory 数据所有权；OpenCode 外部消息需进入语义回忆索引 | 保留，属于产品同步边界而非重复持久化 |

### 针对禁止重复实现的逐项确认

- **重复 Agent Loop**：无。`MastraChatEngine` 使用原生 `Agent.stream()`；`consumeStreamWithApprovals()` 只恢复 Mastra 原生 `approveToolCall`/`declineToolCall` 的审批悬挂；`OpenCodeV2Engine` 消费 OpenCode SDK 事件流；没有自建 LLM 循环。
- **重复 Memory Engine**：无。`MatrixMemoryEngine` 只提供 Matrix recall DTO、context note 元数据、thread 对齐/截断与状态映射，实际存储、Semantic Recall、Working Memory、Observational Memory 均由 `@mastra/memory` 管理。
- **重复 Workflow Engine**：无。所有 workflow 使用 `createWorkflow`/`createStep` 并通过 `mastra.addWorkflow` 注册；`startMastraWorkflow`/`resumeMastraWorkflow` 只是调用原生 Mastra API 的业务入口。
- **重复 HTTP Client**：无重复运行时客户端。Matrix 业务路由使用轻量 `fetch` helper；原生 Mastra APIs 统一走官方 `@mastra/client-js` `MastraClient`。
- **重复 SSE Parser**：无。客户端仅使用 `eventsource-parser`；服务端仅使用 Hono `streamSSE` 发送，Matrix `SSEEventBus` 负责业务事件 ring buffer、副作用与回放，不解析 SSE 帧。
- **重复文件系统与编码工具**：无重复文件搜索实现。Code/workspace 文件搜索统一经 Mastra `LocalFilesystem` fallback 或 OpenCode SDK；编码/解码单点位于 `mastra/workspace/file-encoding.ts`。`mastra/workspace/capabilities.ts` 的 `.matrix/.opencode` 发现和 `rag-files.ts` 的受控文档遍历保留为不同业务语义（前者需支持项目命令/技能发现顺序，后者需扩展名白名单、大小限制与敏感文件过滤），不是重复 SDK 能力。
- **重复缓存、重试、请求管理**：已消除 `streamWorkflowRun` 重复 create-run、client HTTP helper 重复、turn profile 网络查询重复；`ModelRouter` profile TTL cache、`OpenCodeEngine` 5 秒 availability cache、MCP agent tool cache、`SSEEventBus` duplicate event id 去重均属于具体生命周期需求，未发现第二套通用缓存/重试引擎。
- **无价值 SDK 包装**：`embedding-model.ts` 已在任务 08 删除；`mastra/rag/mastra-rag.ts` 的 query embedding helper 现在直接委托 `EmbeddingProvider.asEmbeddingModel("query")`。`client-sdk/src/client.ts` 的 `OmniClient` 是 Matrix 业务 API 聚合器，不是 Mastra SDK 的有效包装。
- **SDK 私有 API/深层导入**：生产代码中未发现 `@mastra/*/dist/*` 或未经 package `exports` 暴露的路径。使用的 `@mastra/core/*` 子路径均存在于 `@mastra/core@1.90.0` 的 `exports` 中；`@opencode/client/service` 也是公开 export。唯一内部 API 依赖为 compat 中的 `Mastra.__hasInternalWorkflow/__registerInternalWorkflow`，有明确 1.90.0 缺口和删除条件。
- **测试替身混入生产 `src/`**：未发现。测试向量/Mock LLM 都位于 `tests/`；`src/` 中 `InMemory` 仅指 `ApprovalGate.listInMemoryPending()` 对内存中待审批门的查询，不是测试替身。

## 5. 已完成替换

### 历史任务（01–08）已经完成的原生化替换

1. OpenCode 超时/取消使用 SDK `RequestOptions.signal`、`AbortSignal.timeout()`、`AbortSignal.any()`，移除手写 timer + `Promise.race` 等待。
2. Mastra 消息文本提取统一走公开 `convertMessages(...).to("AIV5.UI")`，保留 memory/guardrail 两类空白语义。
3. OpenCode 外层 Engine 删除纯转发方法，使用 SDK `ModelRef` 与原生错误判定函数。
4. Workspace 文件搜索统一：OpenCode SDK → Mastra `LocalFilesystem.readdir()` 离线 fallback；`/capabilities/fs/*` 与 `/opencode/fs/*` 共享入口。
5. `project_edit` / `project_test` 分别接入 Mastra Workspace 原生 `editFileTool` / `writeFileTool` / `executeCommandTool`，保留 Matrix 审批、写锁、Diff、SSE 和路径边界。
6. OpenCode Turn Runner 合并重复 text/reasoning 通道，去重重复事件，统一 interrupt 保护，并释放 SSE 订阅迭代器。
7. 删除 `vscode-languageserver-protocol` 自定义协议层，LSP Worker 改为固定内部消息；离线 JS/TS definition/references 保留，AST 分析统一原生 `@ast-grep/napi`。
8. 删除 `createMastraEmbeddingModel` 纯转发兼容文件；保留并最小化 PgVector halfvec、TokenLimiter 历史输入规范化、scoreTraces 内部 workflow 注册。

### 本次审计完成的替换/清理

- `client-sdk/src/workflows.ts`：启动 workflow 只创建一次原生 `Run`。
- `client-sdk/src/http.ts`：合并重复 HTTP 请求实现。
- `core-infra/src/llm/model-router.ts`：删除无调用方的旧消息清洗代码。
- `agent-server/src/engines/mastra-engine.ts`：能力 profile 改为同步读取已有缓存，避免 turn 路径重复查询。
- `packages/agent-server/package.json` + `bun.lock`：`pg` 移到 `devDependencies`。

## 6. 保留的业务适配层

| 模块 | 基于的原生能力 | 保留原因 | 删除/简化条件 |
|---|---|---|---|
| `mastra/memory/mastra-memory.ts` | `@mastra/memory` `Memory` | Matrix recall DTO、context note 元数据、thread 标题同步、按 UI transcript 截断、状态面板 | 若 Matrix 产品 DTO 消失或直接由 Mastra API 承担 UI 契约 |
| `mastra/memory/memory-config.ts` | `Memory` + `ToolCallFilter` + `TokenLimiterProcessor` | Matrix Working Memory 模板、工具过滤策略、默认 token 预算与配置映射 | 若配置/产品默认值迁移到统一配置中心 |
| `mastra/context/context-budget.ts` | Mastra token limiter + Matrix ModelCapabilityProfile | 当前 `@mastra/core@1.90.0` 无公开可复用的文本/工具 schema token 估算 API；预算策略属于 Matrix 模型能力配置 | Mastra 公开等价的 `estimateTokenCount`/schema estimator 后 |
| `mastra/adapters/message-adapter.ts` | `@mastra/core/agent/message-list` `convertMessages` | Matrix 产品 transcript 持久化/SSE 契约、附件编码、历史 formatless 消息兼容 | 产品数据格式统一为 Mastra V2 且原生解析覆盖历史格式后 |
| `mastra/workspace/mastra-workspace.ts` + `coding-tools.ts` | Mastra Workspace / `LocalSandbox` / native edit/write/execute tools | 保留既有工具 ID/schema、审批门、写锁、Diff 事件、Code 模式只读工具边界 | 若客户端契约允许直接使用原生 Mastra workspace tool id/schema |
| `mastra/workspace/file-suggestions.ts` | `LocalFilesystem` | 前端文件名子串搜索/受限 BFS 预算/隐藏目录过滤是 Matrix UI 行为，原生 recursive listing 无此预算与语义 | Mastra 提供相同受限 search 参数后 |
| `mastra/workspace/lsp.ts` + `lsp-worker.ts` | TypeScript LanguageService + Mastra/OpenCode 边界 | 离线 JS/TS definition/references，不依赖外部 language server 或 OpenCode | OpenCode 或 Mastra 提供等价离线 references API 后 |
| `mastra/rag/mastra-rag.ts` + `hybrid-retrieval.ts` | `@mastra/rag` `MDocument`/`GraphRAG`/`rerank`/vector tools | RAG 产品目录、版本化写入回滚、双路 RRF（代码符号/路径/CJK lexical）是 `@mastra/rag` 当前未覆盖的检索语义 | `@mastra/rag` 提供等价 lexical/code hybrid 后 |
| `mastra/mcp/mastra-mcp.ts` | `@mastra/mcp` `MCPServer`/`MCPClient` | Matrix 内置 macOS/Git/ImageGen 工具、审批风险级别、工具名安全映射、外部服务器允许列表 | 无，属于产品内建工具 |
| `mastra/evals/mastra-evals.ts` + `scorers.ts` | `@mastra/evals` prebuilt scorers + `@mastra/core/evals` | Matrix judge 本地优先路由、背景并发/节流、汇总评分、产品 API 映射 | 若产品评估策略迁出 |
| `mastra/processors/*` | `@mastra/core/processors` | Matrix 配置持久化、工具安全规则、dry-run API、事件环 | 若产品 guardrail 配置/事件面板移除 |
| `mastra/auth/mastra-auth.ts` | `@mastra/core/auth` `MastraAuthProvider` | Matrix 本地 bearer/Keychain、extra tokens、WebSocket 同步认证、iframe/Host 安全边界 | 无，属于安全业务边界 |
| `mastra/network/mastra-network.ts` + `network-suite.ts` | Mastra `Agent.network()` | Matrix 任务结果汇总、specialist 配置、评分与 `/network/run` 兼容路由 | 若客户端完全改用原生 `agent.network()` 且不再需要返回结构 |
| `mastra/voice/mastra-voice.ts` | `@mastra/voice-openai`, `@mastra/voice-openai-realtime`, `CompositeVoice` | macOS `say` 离线 fallback、Matrix 音频格式/状态/WebSocket 协议 | 若无 macOS 本地语音回退需求 |
| `mastra/logger/mastra-logger.ts` | `@mastra/core/logger`, `@mastra/loggers` `PinoLogger` | `MatrixRingBufferLogTransport` 供 Matrix logs 面板按 runId/level 查询，Mastra 原生 logger 无此 UI 需求 | 若 logs 面板改读外部日志系统 |
| `client-sdk` 的 Matrix API helpers | `@mastra/client-js` + `eventsource-parser` | `/api/mastra/matrix/*` 是 Matrix 产品路由，MastraClient 不覆盖；必须保留缓存/重连/幂等事件语义 | 若 Matrix 产品 API 迁移为 Mastra 原生 endpoint |

## 7. 兼容层及未来删除条件

当前 `src/mastra/compat/` 只保留 3 个有回归测试和自动 probe 的模块：

| 兼容模块 | 已验证版本 | 当前缺口 | 处理 | 删除条件 | 回归测试 |
|---|---|---|---|---|---|
| `compat/pg-vector.ts` | `@mastra/pg@1.41.0`, `@mastra/core@1.90.0`, `@mastra/memory@1.45.0` | `PgVector.createIndex()` 默认 `vector`；`VectorIndexConfig` 无 `vectorType`，内部 semantic recall/OM/knowledge 索引创建不传 `vectorType`；2304 维需要 `halfvec`（pgvector HNSW `vector` 上限 2000） | 保留最小 `>2000` 自动选择，显式参数优先；不迁移/重建现有索引 | 原生自动选择或公开配置透传 `vectorType` | `tests/mastra-memory.test.ts`, `tests/rag-comparison.test.ts`, `tests/mastra-upgrade-compat.test.ts` |
| `compat/token-limiter.ts` | `@mastra/core@1.90.0` | 原生 `TokenLimiterProcessor` 不处理 `execution-denied` 与历史未包裹 MCP tool result，可能抛出 `part.output.value is not iterable` | 保留 extends 原生类的最小输入规范化；仍由原生完成 token 计数和裁剪 | 原生支持上述输入格式 | `tests/mastra-memory.test.ts`, `tests/mastra-upgrade-compat.test.ts` |
| `compat/internal-workflow.ts` | `@mastra/core@1.90.0` | `scoreTraces()` 只通过 `__getInternalWorkflow("__batch-scoring-traces")` 查找；无公开注册 API | 保留最小幂等注册函数 | Mastra 自动注册或提供公开注册 API | `tests/mastra-upgrade-compat.test.ts`, `tests/mastra-observability.test.ts` |

其他兼容补丁：

| 兼容位置 | 缺口 | 删除条件 | 回归测试 |
|---|---|---|---|
| `mastra/adapters/message-adapter.ts` `toConvertibleMessage` | `convertMessages` 对无 `format: 2` 的历史 `content.parts` 返回空 parts | 原生支持 formatless 历史消息 | `tests/mastra-message-text.test.ts` |
| `mastra/context/context-budget.ts` 估算器 | 无公开等价文本/工具 schema token 估算 API | Mastra 公开可复用的估算器 | `tests/model-profile.test.ts` |
| `opencode/session/sync.ts` | 识别历史 OpenCode 消息标记以保持 transcript 同步 | 历史数据全部带新 `engine` 字段后 | `tests/memory-bridge.test.ts` 等 |
| `bus/sse-bus.ts` legacy event id parsing | 兼容旧 `${timestamp}-${sequence}` replay id | 客户端与服务端全部升级后 | `tests/sse-*.test.ts` |

升级 Mastra 后运行 `bun run mastra:compat`；`compat/registry.ts` 会在版本漂移或有模块被原生覆盖时使审计失败，提示删除对应兼容层。

## 8. 无用依赖清单

- **完全无用生产依赖**：无。
- **处理项**：
  - `pg`（`@matrix-agent/agent-server`）：生产 `src/` 无直接 import，仅测试使用；由 `dependencies` 移至 `devDependencies`。生产通过 workspace 依赖 `@matrix-agent/core-infra` 的 `pg` 使用，不影响运行时和测试。
  - `@mastra/deployer-cloudflare`、`@mastra/deployer-netlify`、`@mastra/deployer-vercel`：`optionalDependencies`，仅在 `MASTRA_DEPLOYER` 显式配置时动态加载，属于按需可选部署能力，保留。
  - `typescript`：虽然表面上是工具链包，但 `src/mastra/workspace/lsp-worker.ts` 在运行时导入 LanguageService，因此保留在 `agent-server` 的 `dependencies`，不能移到 devDependencies。
- 已删除：任务 07 的 `vscode-languageserver-protocol`；任务 08 的 `compat/embedding-model.ts` 纯转发文件；本次审计删除死函数 `sanitizeConversationHistory()`。

## 9. AGENTS.md 合规情况

| 规则 | 状态 | 证据/说明 |
|---|---|---|
| 1. 优先 Mastra 原生能力 | 合规 | 统一 `Mastra` runtime，原生 Agent/Memory/Workflow/RAG/MCP/Evals/Observability/Auth/Workspace/Voice 均直接使用 |
| 2. 新功能前检查官方 API | 合规 | 本次审计核对 `@mastra/core@1.90.0`、`@mastra/client-js@1.66.0` exports/类型和源码 |
| 3. 已提供能力禁止重复实现 | 合规 | 无重复 Agent Loop/Workflow Engine；本次修复重复 run 创建、HTTP helper、profile 查询 |
| 4. 禁止仅转发 Mastra 的 Engine/Manager/Service | 基本合规 | `embedding-model` 已删除；保留的 `Matrix*Engine` 均有 Matrix DTO/权限/路由/预算等业务语义，非纯转发 |
| 5. 优先直接使用 Mastra/OpenCode 原语 | 合规 | Agent/Workflow/处理器/工具/SDK 直接调用；没有通用 SDK wrapper 层 |
| 6. 优先使用 `MastraServer` HTTP API | 合规 | `/api/mastra` 挂载原生 `MastraServer`；Matrix 自建路由仅覆盖产品专属 `/matrix/*`、SSE、OpenCode、RAG hybrid 等 |
| 7. TypeScript 客户端优先 `@mastra/client-js` | 合规 | `OmniClient.getMastraClient()` 与 panels 直接调用官方 client；自定义 fetch 仅 Matrix 专属接口 |
| 8. 自定义 API 仅 Matrix 特有业务 | 合规 | `routes/mastra-routes.ts` 已按领域拆分，注释明确仅保留 Matrix 业务端点 |
| 9. 自定义适配层须有业务价值 | 合规 | 见第 6 节保留业务适配层表 |
| 10. 避免重复持久化 Mastra 状态 | 合规 | Matrix 表拥有产品 transcript；Mastra storage 拥有 Memory/Workflow/Scores/Observability；OpenCode bridge 仅存语义回忆派生日志 |
| 11. 禁止另建 Runtime/Agent Loop/Workflow Engine/Memory Engine | 合规 | 源码检查无第二套通用实现；审批恢复消费原生 `Agent.approveToolCall/declineToolCall` |
| 12. 本地 MLX/OpenCode/Apple 通过扩展机制接入 | 合规 | MLX 通过 guarded model/queue；OpenCode 通过官方 SDK；macOS `say`/AppleScript 通过 Mastra Voice/MCP 工具扩展 |
| 13. 测试替身禁止在生产 `src/` | 合规 | 搜索 `Mock/Fake/InMemory` 未发现生产测试替身；`InMemory` 仅是 ApprovalGate 内存 pending 描述 |
| 14. 数据所有权明确 | 合规 | Drizzle schema 仅包含 Matrix 业务表；`@mastra/pg` 存储 Memory/Workflow/Eval/Observability；无镜像 Mastra 表 |
| 15. 自定义/适配层记录原因 | 合规 | compat 注释、registry、context-budget/message-adapter 注释记录版本/缺口/场景/删除条件/测试 |
| 16. Mastra 升级后重新检查兼容逻辑 | 合规 | `scripts/audit-mastra-compat.ts` + `tests/mastra-upgrade-compat.test.ts` + `VERIFIED_MASTRA_VERSIONS` 基线 |

补充说明：未发现 SDK 私有模块深层导入、`@ts-ignore`、`@ts-expect-error`、`@ts-nocheck`。`as unknown as` 仅用于测试或明确的外部类型边界（如 `Worker` Web API、Mastra auth request 类型桥接、测试替身），未用于绕过公开 API 覆盖的内部接口；兼容层唯一的内部 API 为已验证的 Mastra `__*InternalWorkflow`。

## 10. 测试验证结果

执行环境：macOS，Bun 1.4.5，工作目录 `ts-stack`。

| 检查 | 结果 |
|---|---|
| `bun run typecheck`（8 个 workspace） | **8 successful / 8 total** |
| `bun run test`（全部 workspace） | **6 successful / 6 total**；`agent-server` 469 pass / 14 skip / 0 fail；`client-sdk` 28 pass / 0 fail；`markdown-renderer` 14 pass / 0 fail；`shared-types` 14 pass / 0 fail；`web` 23 pass / 0 fail；`cli` 3 pass / 0 fail |
| 重点回归 | `client-sdk/tests` 27 → 28 pass（新增 workflow 单次 createRun 测试）；`agent-server` 全量 68 文件通过；`core-infra` 类型检查通过 |
| `bun run mastra:compat` | 通过；3 个保留兼容模块均 `needed` |
| `bun run build` | **3 successful / 3 total** |
| `bun run lint` | 无 error；存在既有 71 warnings + 41 infos（未在本审计中大规模格式化用户代码） |
| `git diff --check` | 通过 |

跳过项：`agent-server` 的 14 个 skip 均为需要显式环境开关的集成测试（`OMNI_PG_INTEGRATION_URL` 的独立 PostgreSQL/pgvector 测试、`MATRIX_LIVE_OPENCODE=1` 的实时 OpenCode 测试、`MATRIX_LIVE_MLX=1` 的实时 MLX 测试）。本次未连接、重建或迁移任何用户数据库/向量索引。

## 11. 剩余风险及建议

1. **真实数据库集成验证尚未在本机执行**：`tests/pgvector-integration.test.ts`、`tests/rag-comparison.test.ts`、`tests/memory-bridge.test.ts` 的 PostgreSQL 用例需要 `OMNI_PG_INTEGRATION_URL`。建议在 CI 使用独立数据库或隔离测试 schema 运行，避免触碰用户数据；现有测试已使用独立 run prefix/回滚清理。
2. **Mastra 兼容层需要随升级重新审计**：`MatrixPgVector`（内部 `createIndex` 无 `vectorType` 透传）、`MatrixTokenLimiter`（`execution-denied`/历史 MCP 输出）、内部 `scoreTraces` workflow 注册。升级时先跑 `bun run mastra:compat` 和 compat 回归测试。
3. **动态上下文预算仍为离线估算**：`@mastra/core@1.90.0` 未公开可复用文本 token 估算入口；当前估算用于请求前预算策略而非消息裁剪，实际裁剪由原生 `TokenLimiterProcessor` 执行。若未来 Mastra 公开稳定估算 API，可删除手写估算器并保留模型能力策略。
4. **离线代码智能保留 Worker**：零外部 language server/无 OpenCode 场景下 `project_lsp` 仍依赖 `typescript` LanguageService Worker；范围被限制在显式文件快照 definition/references。若未来启用 Mastra Workspace LSP，应避免与 `project_lsp` 同时暴露等价工具。
5. **自定义 RAG 双路检索**：lexical/code-symbol/path/CJK RRF 是当前 `@mastra/rag` 未覆盖的 Matrix 业务需求，后续若上游提供等价 hybrid retrieval，可移除 `hybrid-retrieval.ts` 的自定义打分逻辑。
6. **Lint 基线噪音**：全仓已有 71 个 warning 和 41 个 info，主要是 React hook 依赖提示、未使用测试参数和格式建议，未在本审计中批量修复以避免无关格式改动；建议单独做一次低风险 lint 清理。
7. **可选云端 deployer 与实时集成**：`@mastra/deployer-*` 仅在配置后加载，真实部署、实时 OpenCode/MLX 路径需在具备对应环境时继续作为发布前集成验证。

## 12. 后续历史代码清理（2026-12-18）

在不改变现有功能、HTTP/SSE 契约和数据结构的前提下，对全仓执行了第二轮历史代码清理：

### 删除的死文件与死代码

- 删除 Web 未引用的兼容 barrel `ts-stack/apps/web/src/components/workbench/MastraPanels.tsx`（各面板已由 `SettingsDialog` 直接从 `panels/*` 懒加载）。
- 删除 macOS 未引用的 `WorkbenchIndicators.swift`（历史遗留 `PulsingDots`，主工作台/悬浮窗已使用共享组件）。
- 删除明确无调用方的内部函数/常量/测试接缝：
  - `core-infra`：`summarizeModelProfile()`、`deletePushDevice()`、未使用的 `MemorySourceMode` / `MemoryKind` 类型及未使用的 Drizzle `New*Row` 插入类型。
  - `agent-server`：`mapThreadToSummary()`、`READONLY_WORKSPACE_TOOL_NAMES`、`OpenCodeV2Engine.configuredClient` 私有访问器，以及 OpenCode turn runner 内部未使用的 `model` 参数。
  - `client-sdk`：未使用的 `normalizeAuthToken()`。
  - Web：`updateCachedSession()`、`setCachedApprovals()`、未引用的 `SendIcon` / `CpuIcon` / `GlobeIcon` 图标导出，以及各组件中未使用的导入/参数。
  - CLI / WebView：未使用的类型导入、`SyntaxStyle` / `ThemePalette` 导入与 demo 中未使用的局部变量。
- 移除未使用的 `InteractionMode` 参数：`ModelRouter.listSelectableModels()` 不再接收无行为的 `mode`，`ModelRouter.normalizeTier()` 仅保留必需的 `tier`；对应路由与测试已同步。
- 移除 `@matrix-agent/markdown-renderer` 中未使用的 `react-dom` peer/dev 依赖与 `@types/react-dom`。

### 保留的公开兼容接口

- `@matrix-agent/shared-types`、`@matrix-agent/client-sdk`、`@matrix-agent/core-infra` 的既有包入口与契约生成类型保持兼容；`contracts/schemas/*.json` 仍是唯一真源。
- 所有带 Matrix 业务语义的 `Matrix*Engine`、`MatrixMCPHub`、`OpenCodeV2Engine`、`MlxServerModelManager` 与 `ApnsPushService` 保留；没有新增或恢复纯转发 SDK 的 Engine / Manager / Service。
- AgentCoreKit 的公开 Swift API（含 `refreshProjectCatalog` / `activateSkill` / `displayTitle` 等）保持不变，避免破坏外部客户端或后续复用；仅删除 macOS 应用内未引用的私有视图。

### 配置、脚本与文档同步

- `.env.example`：删除已失效的 `MLX_IMAGE_QUANTIZE`，补齐 `OMNI_ALLOWED_HOSTS`、`MLX_REPETITION_PENALTY`、`MLX_REPETITION_CONTEXT_SIZE`、`EMBEDDING_TIMEOUT_MS`、`IMAGEGEN_MODEL`、`OPENCODE_SERVER_USERNAME`、`OPENCODE_SERVER_PASSWORD`、`MCP_SERVERS_JSON`、`MEMORY_RESOURCE_ID`、`MEMORY_LAST_MESSAGES`、`MEMORY_MAX_HISTORY_TOKENS`、`MEMORY_SUMMARIZE_THRESHOLD_TOKENS`、`MEMORY_FILTER_TOOL_STEPS` 等 `CoreConfig` 实际读取项。
- `.github/workflows/ci.yml`：移除引用已删除 `infra/postgres/002_phase3_perf_indexes.sql`、`003_message_client_request_id_unique.sql` 的 PostgreSQL 初始化步骤，改为应用 `core-infra/drizzle/0000_matrix_business_baseline.sql` 版本化基线迁移。
- `infra/mlx-imagegen/server.py`、`restart-imagegen.sh`、`start-all.sh`、`core-infra/config.ts`、`imagegen-provider.ts`：清理残留的 `mlx_lm.server` / `mflux` 等旧 Python 服务描述，统一为 MLX Swift 文本/VLM 服务与 `mlx-vlm` Flux3 Pipeline 的当前架构。
- `contracts/schemas/server.schema.json`：修正健康检查 MlxFlag 字段描述中的 `mlx_lm.server` 旧名称并通过 `bun contracts/codegen/generate.ts` 重新生成 TS/Swift/OpenAPI 产物。
- `apple-stack/macOS-App/README.md`：从 Phase 4 计划稿更新为当前主窗口 + 悬浮窗、共享组件、Settings/Inspector、WebAssets 构建与 `.app` 打包说明。
- 根 `README.md`：移除失效的 `MLX_IMAGE_QUANTIZE` 配置说明，修正 VLM 重启参数说明。
- 源码注释：清除过时的 Phase 编号与 `mlx_lm` / mflux 描述。
