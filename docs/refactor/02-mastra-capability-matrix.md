# Phase 2: Mastra 原生能力对照表与服务端架构收敛审计

> 生成日期：2026-12-16
> 核对基准：当前锁定的本地安装版本（`ts-stack/packages/*/node_modules/@mastra/*`）

## 1. 当前安装的 Mastra 生态版本

| 包名 | 实际安装版本 | 职责 |
| --- | --- | --- |
| `@mastra/core` | `1.89.0` | `Mastra`, `Agent`, `createTool`, `createWorkflow`, `createStep`, `Processors`, `TokenLimiterProcessor`, `createScorer`, `runEvals`, `Datasets`, `Schedules`, `BackgroundTasks`, `Workspace` |
| `@mastra/memory` | `1.43.0` | `Memory`（Working Memory、Semantic Recall、MessageHistory、Observational Memory、Thread Summarization） |
| `@mastra/pg` | `1.40.0` | `PostgresStore`、`PgVector`（含 `vectorType: "halfvec"`、`bit`、`sparsevec`） |
| `@mastra/hono` | `1.7.31` | `MastraServer` 原生 HTTP API（`/api/mastra/*`） |
| `@mastra/evals` | `1.10.13` | 预置 LLM/Code Scorers（`createAnswerRelevancyScorer`, `createFaithfulnessScorer`, `createCompletenessScorer` 等） |
| `@mastra/rag` | `2.8.3` | `MDocument`, `GraphRAG`, `rerank`, `rerankWithScorer`, `createVectorQueryTool`, `createGraphRAGTool` |
| `@mastra/mcp` | `2.13.0` | `MCPServer`, `MCPClient` |
| `@mastra/observability` | `1.25.1` | OTel Tracing、`Observability` |
| `@mastra/otel-exporter` | `1.6.5` | OTLP Exporter |
| `@mastra/loggers` | `1.3.12` | `PinoLogger` / `ConsoleLogger` |
| `@mastra/voice-openai` | `0.13.5` | `OpenAIVoice`（OpenAI 兼容 STT/TTS） |
| `@mastra/voice-openai-realtime` | `0.14.12` | `OpenAIRealtimeVoice` |
| `@mastra/client-js` | `1.65.0` | `MastraClient` TypeScript SDK |

---

## 2. Mastra 原生能力对照表（13 个核心模块）

| 当前实现 | Mastra 原生能力 | 当前版本支持情况 | 替换策略 | 自定义保留原因 | 回归测试 |
| --- | --- | --- | --- | --- | --- |
| `MatrixPgVector` (`memory/mastra-memory.ts`) | `@mastra/pg` `PgVector` (`vectorType: "halfvec"`) | **部分支持**：`PgVector@1.40.0` 显式调用 `createIndex({ vectorType: "halfvec" })` 已支持，但默认值为 `"vector"`；且 `@mastra/core@1.89.0`（L34889/52358/70200）与 `@mastra/memory@1.43.0`（L44809）自动创建索引时**未传 `vectorType`**，无法配置 `halfvec`。 | **保留最小兼容子类**（10 行），并补齐版本依据注释与单元测试 | 本地 EmbeddingGemma-2 为 **2304 维**，超过 pgvector `vector` 2000 维索引上限；必须由子类在 `dimension > 2000` 时自动填充 `vectorType: "halfvec"` 以防 Memory 自动建表失败。 | `tests/mastra-memory.test.ts`（显式/自动创建 2304 维 `halfvec` 与 <=2000 维 `vector` 验证） |
| `MatrixTokenLimiter` (`memory/mastra-memory.ts`) | `@mastra/core/processors` `TokenLimiterProcessor` | **存在缺陷**：已核对 `@mastra/core@1.89.0` `countPromptMessageTokens()`（L30835-30848），未处理 V3 `{ type: "execution-denied" }`（无 `.value` 数组）及旧 MCP 未封装 `tool-result`，直接抛出 `TypeError: part.output.value is not iterable`。 | **保留最小兼容子类**，导出并补齐 5 类边界回归测试 | 防止审批拒绝（`execution-denied`）或历史旧会话 MCP 工具结果导致整个对话回合崩溃；且在送入父类计数后原样还原 `execution-denied` 语义。 | `tests/mastra-memory.test.ts`（V2/V3、`execution-denied`、旧 MCP 原始输出、Token 截断与统计） |
| `MatrixMemoryEngine` (`memory/mastra-memory.ts`) | `@mastra/memory` `Memory` + `@mastra/pg` `PostgresStore` + `ToolCallFilter` | **完全支持核心记忆能力**（Working Memory、Semantic Recall、Observational Memory、Thread Summarization）。 | **精简保留**：删除无意义包装（如 `summarizeThread` 多余闭包、冗余辅助），保留 Matrix 专属策略与桥接方法 | 承载 Matrix 特有配置（MLX/DeepSeek 上下文窗口动态限流、默认过滤工具列表 `DEFAULT_FILTERED_TOOLS`、与 Matrix `sessions` 对齐的 `getMemoryCallOptions` / `truncateThreadMessages` / `syncThreadTitle` / `saveContextNote`、OM 事件追踪）。 | `tests/mastra-memory.test.ts`, `tests/mastra-studio-deployer.test.ts` |
| `MemoryBridge` (`bridge/memory-bridge.ts`) | `@mastra/memory` 跨线程/Resource 记忆 | **不支持外部 OpenCode 原生会话同步**（仅管理 Mastra 自身线程）。 | **保留并明确边界**（仅处理 `metadata.engine === "opencode"` 的外部会话摘录） | 普通 Chat/Code 回合已共享同一 Mastra Thread，无重复持久化；仅在切换模式涉及外部 OpenCode 原生端点时，将 OpenCode 产物蒸馏到 `@mastra/memory` 并将 Working Memory 注入 OpenCode Prompt。 | `tests/mastra-runtime-adapters.test.ts` |
| `MatrixWorkflowEngine` (`workflows/mastra-workflows.ts`) | `@mastra/core/workflows` `createWorkflow`, `createStep`, `.parallel`, `.branch`, `.dountil`, `.foreach`, `suspend/resume`, `Mastra.addWorkflow` | **完全支持**（含原生持久化、流式与 `/api/mastra/workflows/*`）。 | **模块化拆分 + 精简**：将 1,178 行单文件按业务拆分为独立 Workflow 文件（`shared.ts`, `context-collector.ts`, `memory-archive.ts`, `daily-briefing.ts`, `workspace-audit.ts`, `iterative-research.ts`），移除无业务价值的冗余封装，保留 `MatrixWorkflowEngine` 兼容注册入口。 | 保留 5 个 Matrix 业务工作流定义（含 `OMNI_WORKSPACE_ROOTS` 安全边界、Apple Calendar/Notes MCP 编排、MLX `executeWithGuard` 调度）及现有 Workflow ID 兼容性。 | `tests/mastra-workflows.test.ts` |
| `MatrixEvalsEngine` (`evals/mastra-evals.ts`) | `@mastra/core/evals` (`createScorer`, `runEvals`, `Mastra.addScorer`, `scores` 存储域) + `@mastra/evals/scorers/prebuilt` | **完全支持** Scorer 定义、注册、批量执行与 `scores` 持久化。 | **按职责拆分 + 清理冗余**：将 1,492 行单文件拆分为 `evals/scorers.ts`（预置/自定义 Scorer 与指标目录）+ `evals/mastra-evals.ts`（Judge 路由与 MLX 低优先级调度、Mastra `scores` 域持久化与聚合摘要），移除多余内部闭包包装。 | 保留 Matrix 特有的 Judge 路由优先级（云端优先、本地 MLX 走 `priority: "low"` 串行防抢占前台聊天）、`EvalSummary` 复合安全/总分指标，以及零成本在线 Code Scorer 采样配置。 | `tests/mastra-evals.test.ts`, `tests/mastra-guardrails-scorers-vnext.test.ts`, `tests/mastra-observability.test.ts` |
| `MatrixRagEngine` (`rag/mastra-rag.ts`) | `@mastra/rag` (`MDocument`, `GraphRAG`, `rerank`, `rerankWithScorer`, `createVectorQueryTool`, `createGraphRAGTool`) | **完全支持**文档切块、元数据提取、重排与图检索。 | **保留业务适配层**（底层已 100% 复用 `@mastra/rag` + `MatrixPgVector`） | 承载 Matrix 本地知识库业务规则：`OMNI_WORKSPACE_ROOTS` 与敏感文件阻断、SHA-256 增量去重、版本化原子向量替换与失败回滚、`rag_documents` 业务目录同步、拒绝在本地 MLX Embedding 降级为 hash 时污染神经向量索引。 | `tests/mastra-rag.test.ts`, `tests/rag-path-guard.test.ts`, `tests/embedding-provider.test.ts` |
| `MatrixGuardrailsEngine` (`guardrails/mastra-guardrails.ts`) | `@mastra/core/processors` (`UnicodeNormalizer`, `RegexFilterProcessor`, `PromptInjectionDetector`, `ModerationProcessor`, `PIIDetector`, `SystemPromptScrubber`, `BatchPartsProcessor`, `ProcessorRunner`, `TripWire`) | **完全支持**所有确定性与 LLM 护栏处理器。 | **精简保留**：清理 `checkText` 内冗余 `runCheck` 闭包包装，保留原生 Processor 链组装与审计事件环缓。 | 承载 Matrix 安全策略配置（附加 `openai-key`/`github-token` 正则规则、云端/本地快速护栏模型路由、Dry-Run 检测与近 100 条审计事件统计）。 | `tests/mastra-guardrails-scorers-vnext.test.ts` |
| `MatrixVoiceEngine` (`voice/mastra-voice.ts`) | `@mastra/core/voice` (`CompositeVoice`, `MastraVoice`) + `@mastra/voice-openai` + `@mastra/voice-openai-realtime` | **完全支持** STT/TTS/Realtime 抽象及 `/api/mastra/agents/matrixChat/voice/*` 原生端点。 | **保留**（已直接挂载到 `Agent({ voice })` 并由原生 MastraServer 提供 STT/TTS） | 提供 macOS 原生 `/usr/bin/say` 零配置 `MacOSSayTTSVoice` 扩展实现、按连接隔离的 `OpenAIRealtimeVoice` 工厂及 `/voice/status` 配置状态聚合。 | `tests/mastra-voice.test.ts` |
| `MatrixMCPHub` (`mcp/mastra-mcp.ts`) | `@mastra/mcp` (`MCPServer`, `MCPClient`) + `@mastra/core/tools` (`createTool`) | **完全支持**内置 MCP 服务暴露与外部 stdio/HTTP MCP 挂载。 | **保留**（已直接使用 `MCPServer`、`MCPClient` 与 `Mastra({ mcpServers })`） | 承载 macOS AppleScript、Git 安全只读检查、本地 FLUX 3 ImageGen 工具注册、按风险等级自动设置 `requireApproval`、LLM 安全工具名映射及动态挂载/卸载外部 MCP Server。 | `tests/mcp-registry.test.ts`, `tests/security-boundary.test.ts` |
| `MastraChatEngine` (`engines/mastra-engine.ts`) | `@mastra/core/agent` (`Agent.stream`, `approveToolCall`, `declineToolCall`, `RequestContext`, `smoothStream`) | **完全支持** Agent 执行、审批中断恢复与流式输出。 | **保留薄适配层**（Agent 定义/Context/Tools/Stream/Message 持久化已拆至 `src/mastra/*`） | 仅负责单回合业务编排：MLX 串行模型锁与权重切换（`runWithModelGuard`）、回合超时挂起/恢复（`TurnDeadline`）、Mastra `fullStream` 到 Matrix 多端 SSE 协议转换、`ApprovalGate` 审批循环与产品 `messages` 表落盘。 | `tests/mastra-engine-singleton-structured.test.ts`, `tests/mastra-guardrails-scorers-vnext.test.ts` |
| `ModelRouter` (`core-infra/src/llm/model-router.ts`) | `@ai-sdk/openai-compatible` + Mastra `MastraModelConfig` | **不支持 Apple Silicon 本地 MLX 串行调度与采样防退化** | **保留**（Phase 3 进一步升级统一本地资源调度） | 管理本地 `mlx_lm.server` / `mlx_vlm.server` / 云端 DeepSeek 路由、MLX `repetition_penalty` 防退化注入、以及 `MLXSerialQueue` 统一内存互斥调度。 | `tests/model-router.test.ts`, `tests/mlx-queue.test.ts` |
| `OpenCodeV2Engine` (`engines/opencode-engine.ts`) | Mastra `createTool` 委派机制（`delegate_opencode`, `opencode_command`, `opencode_skill`） | Mastra 负责主 Agent 编排；OpenCode 为可选专业编程执行器。 | **收敛边界**：普通 Chat/Code 均走 Mastra 主循环，OpenCode 仅作为 `CodingExecutor` 通过 Mastra Tools 按需委派及承接显式 OpenCode 原生能力路由；清理重复/无用逻辑，保留取消、审批、工作区隔离与错误恢复。 | 仅用于重度跨文件编程委派与 OpenCode 2.x 原生命令/技能/表单/远程会话同步；绝不维护第二套主 Agent Loop。 | `tests/opencode-engine-no-fallback.test.ts`, `tests/opencode-routes.test.ts`, `tests/opencode-delegation-tool.test.ts` |

---

## 3. MastraServer 与自定义 HTTP API 收敛核查

### 已收敛至 MastraServer 原生 API（`{MASTRA_API_PREFIX}/*`，默认 `/api/mastra/*`）
以下通用能力已完全由 `@mastra/hono` `MastraServer` 原生提供，**无重复自定义路由**：
- **Agents**: `/api/mastra/agents/*`（含 `matrixChat`, `researchAgent`, `workspaceAgent`, `writerAgent`, `networkSupervisor`）
- **Workflows & Runs**: `/api/mastra/workflows/*`（`create-run`, `stream`, `resume-stream`, `runs/:runId`）
- **Memory**: `/api/mastra/memory/*`（Working Memory 读写、Semantic Recall 搜索、Threads 管理）
- **Voice STT/TTS/Speakers**: `/api/mastra/agents/matrixChat/voice/*`
- **Scorers & Scores**: `/api/mastra/scores/*`
- **Datasets & Schedules & Observability Traces**: `/api/mastra/datasets/*`, `/api/mastra/schedules/*`, `/api/mastra/observability/*`

### 保留的 Matrix 特有业务 API（`/api/mastra/matrix/*`）
经逐条核查，全部为 Matrix 产品业务与本机设备能力，Mastra 原生不覆盖：
- `sessions/*` & `messages` & `abort` & `truncate` & `mode`：多端统一会话/消息/队列幂等/中断恢复
- `events` & `sessions/:id/events`：多端统一 SSE 总线（含 `serverInstanceId`、`Last-Event-ID` 重放与 `ActiveStreamSnapshot`）
- `approvals/*` & `sessions/:id/forms/*`：跨端人机审批与表单交互
- `models` & `workspaces/*` & `capabilities/*` & `chat/workspace/skills` & `mcp/*`：本地 MLX 模型目录、macOS 工作区浏览与能力发现
- `assets/:assetId(/*)`：本地生成图片与缩略图受控资源端点
- `rag/*`：本地文件/目录 RAG 知识库与 GraphRAG 管理
- `network/*`：Matrix 定制多智能体协作 SSE 流协议
- `evals` & `voice/status` & `voice/realtime` & `observability/summary` & `logs/*` & `push/device-token` & `opencode/*`：产品状态聚合、实时语音 WS、本机日志尾读、APNs 推送与可选 OpenCode 能力

---

## 4. Phase 2 实施清单

1. **Memory / Vector / TokenLimiter (`6.6`)**：保留并导出 `MatrixPgVector` 与 `MatrixTokenLimiter` 最小兼容层，在代码注释中标明 `@mastra/pg@1.40.0` / `@mastra/core@1.89.0` / `@mastra/memory@1.43.0` 实测原因，补充 `MatrixTokenLimiter` 5 项完整回归测试（tool-result、V2/V3、`execution-denied`、旧会话消息、Token 统计与截断）和 `MatrixPgVector` 2304 维 `halfvec` 回归测试；清理 `MatrixMemoryEngine` 内部无意义包装。
2. **清理无业务价值封装 (`6.2`)**：清理 `mastra/hub.ts` / `mastra-guardrails.ts` / `mastra-memory.ts` / `mastra-evals.ts` 中的冗余闭包与纯转发代码，同时保持所有公共 API 兼容。
3. **Workflow 模块化重构 (`6.4`)**：将 1,178 行 `workflows/mastra-workflows.ts` 拆分为 `shared.ts`, `context-collector.ts`, `memory-archive.ts`, `daily-briefing.ts`, `workspace-audit.ts`, `iterative-research.ts`, `mastra-workflows.ts`，每个业务 Workflow 独立定义并统一注册到 Mastra。
4. **Evals & Scorers 模块化重构 (`6.5`)**：将 1,492 行 `evals/mastra-evals.ts` 拆分为 `evals/scorers.ts` 与 `evals/mastra-evals.ts`，按评估类型拆分 Scorer，保留低优先级本地 Judge 路由与 Mastra `scores` 持久化。
5. **TypeScript Client SDK 重构 (`6.8`)**：将 1,120 行 `client-sdk/src/index.ts` 按职责拆分为 `http.ts`, `mastra-client.ts`, `sessions.ts`, `approvals.ts`, `workspace.ts`, `rag.ts`, `streaming.ts`, `voice.ts`, `assets.ts`, `client.ts`, `index.ts`，统一错误处理与 `AbortSignal` 支持，保持 100% 公共导出兼容。
6. **OpenCode 集成收敛核查 (`6.9`)**：审查 `opencode-engine.ts` / `opencode-turn-runner.ts` / `opencode-session-lifecycle.ts` / `opencode-session-sync.ts`，确认无第二套主 Agent Loop 且简单文件操作已复用 Mastra Tools，补充边界注释并验证全量 OpenCode 测试。
