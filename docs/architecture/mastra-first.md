# Mastra First 架构

## 一条消息如何执行

1. CLI、Web、macOS 和 iOS 按[共享契约](../../contracts/README.md)提交消息。Matrix 校验身份、工作区和请求参数，记录产品会话并安排回合。
2. Chat 和 Code 普通消息均进入 Mastra。Mastra 负责 Agent、工具、记忆、工作流、检索和评估。Matrix 选择本地或显式指定的云端模型，执行资源调度。
3. 专业编码任务可委派给 OpenCode。Matrix 负责目录约束、写入互斥、审批、取消与结果展示。临时委派和持久会话有不同的生命周期，不能互相替代。
4. Matrix 保存用户可见的消息和审批状态，通过 SSE 推送增量。断线后按事件 ID 重放，无法重放时客户端重新获取会话。Mastra 的线程记忆与产品会话分别持久化，OpenCode 的上下文摘要通过记忆桥同步。

Chat 和 Code 直接注册 Mastra 的 `askUserTool`（`ask_user`）。Mastra 负责输入校验、挂起和工具结果。Matrix 通过 `beforeToolCall` 拒绝空白、重复或只有一个选项的选择题，让模型修正后重试。自由输入题省略选项。普通回复保持原样，不从正文或选项描述推断问题和答案。

一次 `ask_user` 调用只表示一题，一次 `tool-call-suspended` 直接对应一张单题表单；并行调用由 Mastra 逐个挂起，Matrix 逐个提交答案并以字符串或字符串数组调用 `resumeStream`，不做跨调用合并。取消、超时或中止回合时以普通字符串答案向模型说明用户已忽略该问题或中止回合，不再用空字符串和 `beforeToolCall` 映射取消状态。历史卡片继续使用 `question` 和 `questions[]`，OpenCode 表单与跨端 API 保持不变。终止回合时停止恢复；挂起次数保护按 `toolCallId` 计数，不限制不同工具调用总数。进程内的 `QuestionGate` 负责会话隔离、答案校验和客户端重连，服务重启后无法继续提交旧卡片。`question-` 前缀保留给本地表单，禁用 OpenCode 时只列出本地表单，远程提交和取消返回 503。回归用例见 [question-form.test.ts](../../ts-stack/packages/agent-server/tests/question-form.test.ts)。

## Workflows 与 Event Engine

三个 Matrix 业务 workflow（`daily-briefing`、`workspace-audit`、`iterative-research`）及其嵌套子 workflow（`context-collector`、`memory-archive`）从 `@mastra/core/workflows/evented` 创建，运行在 Mastra Event Engine 上。步骤通过 Mastra PubSub 与 workers 逐事件推进，继续使用现有 `@mastra/pg` `PostgresStore` 的并发更新与 workflow step guards，保留嵌套、并行、`foreach`、循环、`branch`、`suspend`/`resume` 以及跨实例共享存储后的恢复行为。

默认部署是单进程：使用 Mastra 默认的 `EventEmitterPubSub` 与 `InMemoryServerCache`，不需要 Redis、Valkey 或其他外部 PubSub 服务。自建服务端在 `src/index.ts` 启动 `mastra.startWorkers()`，并显式调用 `restartAllActiveWorkflowRuns()` 恢复重启前仍活跃的 run；`runtime.close()` 调用 `mastra.stopWorkers()`。`MASTRA_SCHEDULER_ENABLED` 只控制定时调度，关闭时仍会启动 Event Engine workers。

当前不支持多个进程共享同一存储并同时处理 evented workflows：默认进程内 PubSub 不会跨进程投递。扩展为多实例前须改用可重投递的 PubSub（`RedisStreamsPubSub`、`ValkeyStreamsPubSub` 或 `GoogleCloudPubSub`）、共享 server cache，并确认存储支持 workflow step guards（`@mastra/pg` 已支持）。

Agent 继续使用默认执行引擎和 Matrix 现有回合队列、SSE 事件、审批/问题门，不切换到 evented durable execution，避免与现有持久 turn 生命周期和本地审批状态冲突。回归用例见 [mastra-workflows.test.ts](../../ts-stack/packages/agent-server/tests/mastra-workflows.test.ts)。

## 原生能力与源码位置

以下服务端路径相对 [agent-server/src](../../ts-stack/packages/agent-server/src/)，其他包位于 [ts-stack](../../ts-stack/)。

| 依赖 | 项目实际使用 | 主要源码位置 |
|---|---|---|
| `@mastra/core` | `Mastra` 统一运行时、`Agent`、`createCodingAgent`、`createWorkflow`/`createStep`、Event Engine（`@mastra/core/workflows/evented`、workers）、stream smoothing、processors、tools、request-context、Workspace/Skills、schedules、datasets、background tasks、auth、logger、observability span 类型、scoreTraces 内部 workflow | `mastra/hub.ts`, `mastra/agents/*`, `mastra/workflows/*`, `engines/*`, `mastra/memory/*`, `mastra/workspace/*`, `mastra/mcp/*` |
| `@mastra/memory` | 原生 `Memory`、thread/message 持久化、Working Memory、Semantic Recall、Observational Memory、`summarizeThread()` | `mastra/memory/memory-config.ts`, `mastra/memory/mastra-memory.ts` |
| `@mastra/pg` | 统一 `PostgresStore`（Mastra storage 域）与 `PgVector`（语义回忆/向量存储/RAG）；仅保留最小 `MatrixPgVector` halfvec 自动选择兼容层 | `mastra/memory/memory-config.ts`, `mastra/memory/mastra-memory.ts`, `mastra/compat/pg-vector.ts` |
| `@mastra/rag` | `MDocument` 分块与 LLM metadata extraction、`GraphRAG`、`rerank()`/`rerankWithScorer()`、`createVectorQueryTool()`、`createGraphRAGTool()` | `mastra/rag/rag-chunking.ts`, `mastra/rag/mastra-rag.ts`, `mastra/rag/rag-rerank.ts`, `mastra/rag/rag-graph-index.ts` |
| `@mastra/hono` | 原生 `MastraServer` 挂载到 `/api/mastra` 子应用，提供 agents/memory/workflows/scores/datasets/schedules/observability 等原生路由 | `mastra/studio.ts`, `routes/mastra-routes.ts` |
| `@mastra/client-js` | 官方 `MastraClient`、`MastraClientError`、`RequestContext`、`createTool`，用于 Memory/Workflow/Network/Voice 原生调用 | `client-sdk/src/mastra-client.ts`, `client-sdk/src/client.ts`, `streaming.ts`, `workflows.ts`, `voice.ts` |
| `@mastra/mcp` | 原生 `MCPServer` 托管 Matrix 内置工具、`MCPClient` 管理外部 stdio/HTTP MCP servers、代理挂载到 `new Mastra({ mcpServers })` | `mastra/mcp/mastra-mcp.ts` |
| `@mastra/evals` | prebuilt scorer、`createAgentTestRun`/`createTestMessage`、`runEvals()`（来自 `@mastra/core/evals`）及 Mastra scores 持久化 | `mastra/evals/mastra-evals.ts`, `mastra/scorers/scorers.ts`, `mastra/evals/eval-records.ts` |
| `@mastra/observability` | 原生 `Observability`、`MastraStorageExporter`、`SamplingStrategyType`、`SpanType`，可选 `OtelExporter` | `observability/mastra-observability.ts` |
| `@opencode/client` | `OpenCode.make`、`Service.ensure`（启用自动启动）、`Service.discover`（仅发现）、`model.list`（本地配置变更后等待原生索引，不重启共享服务）、session/command/skill/event/fs/form/capability 原生 API，`ClientError`/`isServiceUnavailableError` | `opencode/execution/engine.ts`, `opencode/client/capabilities.ts`, `opencode/session/lifecycle.ts`, `opencode/execution/turn-runner.ts`, `opencode/session/forms.ts` |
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

## 业务适配层及简化条件

| 模块 | 基于的原生能力 | 保留原因 | 删除/简化条件 |
|---|---|---|---|
| `mastra/memory/mastra-memory.ts` | `@mastra/memory` `Memory` | Matrix recall DTO、context note 元数据、thread 标题同步、按 UI transcript 截断、状态面板 | 若 Matrix 产品 DTO 消失或直接由 Mastra API 承担 UI 契约 |
| `mastra/memory/memory-config.ts` | `Memory` + `ToolCallFilter` + `TokenLimiterProcessor` | Matrix Working Memory 模板、工具过滤策略、默认 token 预算与配置映射 | 若配置/产品默认值迁移到统一配置中心 |
| `mastra/context/context-budget.ts` | Mastra token limiter + Matrix ModelCapabilityProfile | 当前 `@mastra/core@1.91.0` 无公开可复用的文本/工具 schema token 估算 API；预算策略属于 Matrix 模型能力配置 | Mastra 公开等价的 `estimateTokenCount`/schema estimator 后 |
| `mastra/adapters/dsml-filter.ts` | Mastra 文本增量 | 部分兼容端点将 DeepSeek 工具调用作为正文返回。Matrix 在 SSE 和产品消息保存前过滤裸标记，保留反引号代码示例。见 [分片测试](../../ts-stack/packages/agent-server/tests/dsml-filter.test.ts) | 支持的端点均稳定返回结构化工具调用后移除 |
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


## 兼容层与回归测试

当前 `src/mastra/compat/` 只保留 3 个有回归测试和自动 probe 的模块：

| 兼容模块 | 已验证版本 | 当前缺口 | 处理 | 删除条件 | 回归测试 |
|---|---|---|---|---|---|
| `compat/pg-vector.ts` | `@mastra/pg@1.41.1`, `@mastra/core@1.91.0`, `@mastra/memory@1.45.0` | `PgVector.createIndex()` 默认 `vector`；`VectorIndexConfig` 无 `vectorType`，Knowledge 已自动选择精度，semantic recall 和 OM 创建索引时仍未传入 `vectorType`；2304 维需要 `halfvec`（pgvector HNSW `vector` 上限 2000） | 显式参数优先，4000 维以内复用 `knowledgeIndexOptions()`，更高维度沿用原有 halfvec 行为；不迁移/重建现有索引 | 原生自动选择或公开配置透传 `vectorType` | `tests/mastra-memory.test.ts`, `tests/rag-comparison.test.ts`, `tests/mastra-upgrade-compat.test.ts` |
| `compat/token-limiter.ts` | `@mastra/core@1.91.0` | 原生计数支持 `execution-denied`，历史 MCP 工具结果仍需转换成 `{ type, value }` 结构 | 子类只规范化输入，原生处理器负责计数和裁剪 | 原生支持上述输入格式 | `tests/mastra-memory.test.ts`, `tests/mastra-upgrade-compat.test.ts` |
| `compat/internal-workflow.ts` | `@mastra/core@1.91.0` | `scoreTraces()` 只通过 `__getInternalWorkflow("__batch-scoring-traces")` 查找；无公开注册 API | 保留最小幂等注册函数 | Mastra 自动注册或提供公开注册 API | `tests/mastra-upgrade-compat.test.ts`, `tests/mastra-observability.test.ts` |

其他兼容补丁：

| 兼容位置 | 缺口 | 删除条件 | 回归测试 |
|---|---|---|---|
| `mastra/adapters/message-adapter.ts` `toConvertibleMessage` | `convertMessages` 对无 `format: 2` 的历史 `content.parts` 返回空 parts | 原生支持 formatless 历史消息 | `tests/mastra-message-text.test.ts` |
| `mastra/context/context-budget.ts` 估算器 | 无公开等价文本/工具 schema token 估算 API | Mastra 公开可复用的估算器 | `tests/model-profile.test.ts` |
| `opencode/session/sync.ts` | 识别历史 OpenCode 消息标记以保持 transcript 同步 | 历史数据全部带新 `engine` 字段后 | `tests/memory-bridge.test.ts` 等 |
| `bus/sse-bus.ts` legacy event id parsing | 兼容旧 `${timestamp}-${sequence}` replay id | 客户端与服务端全部升级后 | `tests/sse-*.test.ts` |

升级 Mastra 后在 `ts-stack` 运行 `bun run mastra:compat`；`compat/registry.ts` 会在版本漂移或有模块被原生覆盖时使审计失败，提示删除对应兼容层。

升级时参考[依赖检查流程](../dependencies.md)。保留适配逻辑需要明确的产品行为或可复现的上游缺口。删除前须验证历史消息、权限和客户端契约。
