# Matrix-AI Mastra 原生化重构报告

> 重构基线：`b6ddd9a` → Phase 1–5 完成
> Mastra 运行时版本：`@mastra/core@1.89.0`、`@mastra/memory@1.43.0`、`@mastra/pg@1.40.0`、`@mastra/rag@2.8.3`、`@mastra/evals@1.10.13`、`@mastra/mcp@2.13.0`、`@mastra/hono@1.7.31`、`@mastra/client-js@1.65.0`、`@mastra/observability@1.25.1`

---

## 1. 重构前后架构对比

### 重构前（双层封装与冗余通道）

```mermaid
flowchart TD
    Clients["Clients (Web / CLI / macOS / iOS)"] --> SDK["OmniClient (1377L / 67 methods)"]
    SDK --> CustomRoutes["115 Custom Routes (mastra-routes + mastra-extended-routes + ai-sdk)"]
    SDK --> MastraServer["@mastra/hono MastraServer"]

    CustomRoutes --> Wrappers["10+ Pass-through / Showcase Engines\n(Schedules / Datasets / BackgroundTasks / Durable /\nOrchestration / Semantic / EventedWorkflows /\nA2A / Channels / Harness)"]
    CustomRoutes --> CustomStream["Custom streamVNext / ReplayRegistry / Structured Wrappers"]
    CustomRoutes --> ProdDoubles["InMemoryRagVectorStore (in src/)"]

    Wrappers --> MastraCore["Mastra Core Runtime (@mastra/core@1.89.0)"]
    CustomStream --> MastraCore
    MastraServer --> MastraCore
    MastraCore --> PG["PostgreSQL 19 + pgvector"]
```

### 重构后（Mastra First 原生架构）

```mermaid
flowchart TD
    Clients["Clients (Web / CLI / macOS / iOS)"] --> NativeClient["@mastra/client-js (MastraClient)"]
    Clients --> MatrixSDK["Slim OmniClient (1061L / 45 Matrix methods)"]

    NativeClient --> MastraServer["@mastra/hono MastraServer (/api/mastra/*)\nAgents / Memory / Workflows / Scores / Datasets / Schedules / Voice / Logs / Observability / A2A"]
    MatrixSDK --> MatrixRoutes["55 Matrix Business Routes (/api/mastra/matrix/*)\nSessions / Turns / SSE / Approvals / Workspaces / Capabilities / OpenCode / RAG / Network / Push"]

    MastraServer --> MastraCore["Unified Mastra Runtime (@mastra/core@1.89.0)\nAgent.stream / smoothStream / addWorkflow / addScorer /\nmastra.schedules / mastra.datasets / mastra.backgroundTaskManager"]
    MatrixRoutes --> BusinessEngines["9 Domain Engines / Adapters\nMastraChatEngine / MatrixMemoryEngine / MatrixRagEngine /\nMatrixWorkflowEngine / MatrixAgentNetworkEngine /\nMatrixEvalsEngine / MatrixGuardrailsEngine /\nMatrixVoiceEngine / MatrixChatWorkspaceEngine"]
    BusinessEngines --> MastraCore
    BusinessEngines --> LocalCaps["Matrix Local Capabilities\nApple MLX / OpenCode V2 / Local Workspace & LSP / ImageGen / APNs / ApprovalGate"]

    MastraCore --> MastraPG["@mastra/pg PostgresStore + MatrixPgVector (halfvec 2304)"]
    BusinessEngines --> MatrixPG["Drizzle ORM Business Tables\nsessions / messages / approval_requests / rag_documents / push_devices"]
```

---

## 2. Mastra 原生能力替换清单

| 原文件 | 原方法或类 | 重复问题 | 替换使用的 Mastra 原生 API | 修改结果 |
| :--- | :--- | :--- | :--- | :--- |
| `src/schedules/mastra-schedules.ts` | `MatrixSchedulesEngine` | 纯转发 `mastra.schedules.*`（CRUD、pause/resume/triggerNow） | `mastra.schedules` + `createMatrixSchedulesConfig()` | 删除类与 DI，仅保留时区/生命周期配置 |
| `src/datasets/mastra-datasets.ts` | `MatrixDatasetsEngine` | 纯转发 `mastra.datasets.*` 与实验对比 | `mastra.datasets` 原生句柄 | 删除类、DI 与 3 个冗余路由，仅保留 `createMatrixDatasetSnapshot()` |
| `src/evals/mastra-evals.ts` | 16 个预置 Scorer 1 行包装函数 | 无逻辑转发 `@mastra/evals/scorers/prebuilt` | 直接使用 `@mastra/evals/scorers/prebuilt` | 删除 16 个包装函数，保留自定义 Scorers 与 MLX Judge 逻辑 |
| `src/engines/mastra-engine.ts`、`src/streaming/vnext-stream.ts` | `generateStructured()`、`streamStructured()`、`streamVNext()`、`runGuardedStream()`、`streamReplayRegistry` | 维护多套等价流式/结构化输出入口与内存回放表 | `Agent.stream()` + `@mastra/core/stream` `smoothStream` | 删除 `vnext-stream.ts` 与冗余入口，统一主对话流管线 |
| `src/background-tasks/mastra-background-tasks.ts` | `MatrixBackgroundTasksEngine` | 重复包装 `backgroundTaskManager` 查询与关闭逻辑 | `mastra.backgroundTaskManager` | 删除类与 DI，仅保留配置与业务执行器注册 `registerMatrixBackgroundExecutors()` |
| `src/workflows/mastra-workflows.ts` | 自定义 Registry、`activeRuns`、`watchWorkflowRun`、`listPersistedRuns` 等 | 重复维护工作流注册表和运行状态 | `mastra.addWorkflow()`、`mastra.getWorkflow(id).createRun()`、原生 `/api/mastra/workflows/*` | 删除约 676 行重复封装，直接注册 3 个业务工作流 + 2 个子工作流 |
| `src/durable/`、`src/orchestration/`、`src/semantic/`、`src/workflows/mastra-evented-workflows.ts`、`src/a2a/`、`src/channels/`、`src/harness/` | 7 个零客户端调用的演示/包装 Engine（含 `@deprecated` `Harness`） | 仅用于展示/二次封装 Mastra 原生 API，无任何客户端调用 | Mastra 原生 Workflow / Agent / A2A / Storage 能力 | 整目录删除 7 个文件及相关路由与 DI |
| `src/streaming/mastra-ai-sdk.ts` | `createMatrixAISdkApiRoutes()` | 挂载 3 条 `/ai-sdk/*` 路由但全仓 0 调用方 | 无需求（客户端使用 Matrix SSE 与 `@mastra/client-js`） | 删除文件并移除 `@mastra/ai-sdk` 依赖 |
| `src/routes/mastra-routes.ts`、`src/routes/mastra-extended-routes.ts` | 16 个零客户端调用的自定义 REST 路由 | 与 `@mastra/hono` 原生路由重复或仅为内部探针 | `@mastra/hono` `MastraServer` 原生路由 | 精简 `mastra-routes.ts`，将唯一在用的 `/chat/workspace/skills` 并入 `workspace-routes.ts` 后删除 `mastra-extended-routes.ts` |
| `packages/client-sdk/src/index.ts` | 22 个零应用调用的旧包装与重复方法 | 重复封装 `@mastra/client-js` 和已被 `capabilities/*` 取代的接口 | `getMastraClient()`（`@mastra/client-js`）+ `capabilities/*` | 净删 316 行冗余方法与未使用类型导入 |

---

## 3. 删除内容

- **删除的生产文件（11 个）**：
  - `ts-stack/packages/agent-server/src/streaming/vnext-stream.ts`
  - `ts-stack/packages/agent-server/src/streaming/mastra-ai-sdk.ts`
  - `ts-stack/packages/agent-server/src/durable/mastra-durable-loop.ts`
  - `ts-stack/packages/agent-server/src/orchestration/mastra-orchestration.ts`
  - `ts-stack/packages/agent-server/src/semantic/mastra-semantic.ts`
  - `ts-stack/packages/agent-server/src/workflows/mastra-evented-workflows.ts`
  - `ts-stack/packages/agent-server/src/a2a/mastra-a2a.ts`
  - `ts-stack/packages/agent-server/src/channels/mastra-channels.ts`
  - `ts-stack/packages/agent-server/src/harness/mastra-harness.ts`
  - `ts-stack/packages/agent-server/src/routes/mastra-extended-routes.ts`
  - （同时移除 `tests/mastra-advanced-capabilities.test.ts`，并将生产代码中的 `InMemoryRagVectorStore` 迁移至 `tests/helpers/in-memory-rag-vector-store.ts`）
- **删除的类（11 个）**：
  - `MatrixSchedulesEngine`、`MatrixDatasetsEngine`、`MatrixBackgroundTasksEngine`
  - `MatrixDurableLoopEngine`、`MatrixOrchestrationEngine`、`MatrixSemanticEngine`、`MatrixEventedWorkflowsEngine`、`MatrixA2AHub`、`MatrixChannelsEngine`、`MatrixHarnessEngine`
  - `InMemoryRagVectorStore`（从生产 `src/rag/mastra-rag.ts` 移除，移入测试目录）
- **删除的方法**：
  - `MastraChatEngine`：`generateStructured`、`streamStructured`、`streamVNext`、`runGuardedStream`
  - `MatrixMemoryEngine`：`getRawMemory`、`getObservationalMemorySnapshot`
  - `MatrixEvalsEngine`：16 个预置 Scorer 1 行包装函数
  - `MatrixWorkflowEngine`：自定义 `activeRuns`、`watchWorkflowRun`、`wrapRunStreamOutput`、`listPersistedRuns` 等
  - `OmniClient`：22 个零应用调用方方法（`getModels`、`switchMode`、`listOpenCode{Commands,Skills,References,Files}`、`readOpenCode{SkillFile,File}`、`findOpenCodeFiles`、`writeOpenCodeFile`、`runSessionCommand`、`activateSessionSkill`、`runWorkflow`、`resumeWorkflow`、`watchWorkflowRun`、`getRagGraphStats`、`rebuildRagGraph`、`runNetworkTask`、`listEvalMetrics`、`runEval`、`runEvalBatch`、`getVoiceSpeakers`）
- **删除的自定义 HTTP API（60 条）**：
  - Phase 1–2：`GET /agent/streams/:runId/replay`、`/schedules/status`、`/datasets/*`（3 条）、`/durable/*`、`/orchestration/*`、`/semantic/*`、`/evented-workflows/*`、`/a2a/*`、`/channels/*`、`/harness/*`、`/background-tasks/*` 等约 41 条
  - Phase 4：`/ai-sdk/{chat,network,workflow/:workflowId}`（3 条）、`POST /memory/threads/:id/summarize`、`GET /rag/graph`、`POST /rag/graph/rebuild`、`GET /evals/metrics`、`POST /evals/run`、`POST /evals/batch`、`GET /guardrails/status`、`POST /guardrails/check`、`POST /scorers/:id/run`、`GET/POST /memory/om/events*`、`GET/POST /mastra/auth/*`、`GET /mastra/logs/status`、`GET /chat/workspace/status`、`POST /chat/workspace/init`（16 条）
- **删除的直接依赖（1 个）**：
  - `ts-stack/packages/agent-server/package.json`：`@mastra/ai-sdk`（并同步更新 `ts-stack/bun.lock`）
- **删除的重复类型**：
  - `client-sdk/src/index.ts` 中的 `ModelsCatalog` 及 15+ 未使用类型导入；`turn-context.ts` 中的 `buildStructuredOutputOptions` 及结构化输出冗余类型。

---

## 4. 保留的自定义能力

| 模块 | 为什么 Mastra 原生实现不能完全满足 | Matrix 自定义逻辑承担的具体职责 |
| :--- | :--- | :--- |
| **Apple MLX & ModelRouter**（`core-infra/src/llm/`、`src/mlx/`） | Mastra 仅提供通用 OpenAI-compatible provider，不管理本机 Apple Silicon 统一内存与多模型进程切换 | `LocalMlxModelManager`、`LocalMlxVlmManager`、`MLXSerialQueue` 串行队列锁、按需切换权重、DeepSeek 官方直连策略、绝不未经用户选择把本地请求转发到云端 |
| **OpenCode V2 集成**（`src/engines/opencode-engine.ts`、`src/routes/opencode-routes.ts`） | Mastra 不内置 OpenCode 2.x 协议与远端会话同步 | 受控委派（`delegate_opencode` / `opencode_command` / `opencode_skill`）、Swift `AgentCoreKit` 依赖的原生 OpenCode 读写与命令接口 |
| **多端 SSE 总线与回合队列**（`src/bus/sse-bus.ts`、`src/turns/turn-queue.ts`） | Mastra 单 Run 流回放仅针对单次 Agent/Workflow 执行，不覆盖多端（Web/CLI/macOS/iOS）跨会话实时同步与排队语义 | 全局/会话级 SSE 扇出、`Last-Event-ID` 断点续传、FIFO 串行排队、用户中断收尾与半成品清理 |
| **本地模型退化检测**（`src/streaming/degeneration-guard.ts`） | Mastra 原生流不针对量化本地模型重复循环输出做实时熔断 | 检测本地 MLX 模型输出退化/死循环并及时终止流 |
| **MatrixPgVector**（`src/memory/mastra-memory.ts`） | `@mastra/pg@1.40.0` 默认使用 `vector`（最大 2000 维），且 `@mastra/memory` 建索引时未透传 `vectorType: "halfvec"`，无法直接支持 EmbeddingGemma-2 的 2304 维向量 | 覆写 `createIndex` 强制使用 `halfvec(2304)` HNSW 索引 |
| **MatrixTokenLimiter**（`src/memory/mastra-memory.ts`） | Mastra `1.89.0` 的 `TokenLimiterProcessor` 在 V2/V3 `execution-denied` tool-result 与旧 MCP 信封结构上存在序列化兼容问题 | 兼容过滤后再交由原生 `TokenLimiterProcessor` 裁剪上下文 |
| **RAG 知识库与一致性保护**（`src/rag/mastra-rag.ts`） | 需与本地 `rag_documents` 目录表协同，并对 `mlx-embeddings` 离线降级做强隔离 | 神经模式强制 `allowFallback: false`、显式本地哈希独立索引 `matrix_rag_chunks_local_hash`、版本化写入与失败回滚、删文档先删向量再删目录行 |
| **ApprovalGate & APNs 推送桥**（`src/approval/gate.ts`、`src/push/apns-sender.ts`） | Mastra 仅负责工具暂停/恢复，不提供跨端审批通知、资源作用域授权及 iOS 锁屏/灵动岛推送 | 会话级/作用域级授权、超时取消、四端实时审批同步与 iOS APNs 后台推送 |
| **本地工作区与代码智能**（`src/workspace/`、`src/mcp/mastra-mcp.ts`） | 需严格执行 `OMNI_WORKSPACE_ROOTS` 白名单、敏感文件保护、macOS AppleScript/Finder/LSP/ast-grep 与 `mlx-vlm` 图片生成 | 本地目录发现、ast-grep 结构分析、Bun Worker TypeScript LSP、受控文件编辑与测试执行、MCP 工具集 |

---

## 5. 数据库变化

- **数据所有权明确**：
  - **Matrix 业务表**（`infra/postgres/001_init.sql` + `core-infra/src/db/schema.ts`）：仅 5 张表——`sessions`、`messages`、`approval_requests`、`rag_documents`、`push_devices`。
  - **Mastra 原生表**（`@mastra/pg` `PostgresStore` + `MatrixPgVector`）：统一托管 Memory Threads/Messages/Working Memory、Workflows 快照、Scores、Datasets、Schedules、Observability 数据及 `matrix_rag_chunks`（神经模式）/`matrix_rag_chunks_local_hash`（显式本地哈希模式）向量索引。
- **是否需要破坏性 Migration**：**无**。本次重构未修改或删除任何现有 PostgreSQL 表结构。RAG 向量空间元数据（`provider`、`model`、`dimensions`、`vectorSpace`、`indexName`、`ingestVersion`）以向后兼容方式记录在 `rag_documents.metadata.embedding` JSONB 字段和向量 chunk metadata 中。
- **数据兼容策略**：
  - 现有聊天记录、Memory、Working Memory 与已入库 RAG 文档保持 100% 兼容，无需清空数据库。
  - 若开启显式本地哈希模式，向量写入独立的 `matrix_rag_chunks_local_hash` 索引，避免污染神经向量索引 `matrix_rag_chunks`；神经端点不可达时直接拒绝入库/查询/重建，绝不混写。
- **回滚方式**：代码级 `git revert` 即可回滚全部改动，无需数据库降级脚本。

---

## 6. 量化对比

| 指标 | 重构前（`b6ddd9a`） | 重构后（Phase 5 完成） | 变化 |
| :--- | ---: | ---: | ---: |
| `agent-server/src` 文件数 | 81 | 71 | **-10 (-12.3%)** |
| `agent-server/src` 生产代码行数 | 26,591 | 21,064 | **-5,527 (-20.8%)** |
| `client-sdk/src/index.ts` 行数 | 1,377 | 1,061 | **-316 (-22.9%)** |
| `client-sdk` `OmniClient` 公开方法数 | 67 | 45 | **-22 (-32.8%)** |
| `core-infra/src` 生产代码行数 | 2,985 | 3,030 | +45（新增向量空间隔离字段与严格模式） |
| `agent-server` Engine 类数量 | 19 | 9 | **-10 (-52.6%)** |
| Matrix 自定义 HTTP 路由数量 | 115 | 55 | **-60 (-52.2%)** |
| `agent-server` 直接依赖数 | 29 | 28 | **-1**（移除 `@mastra/ai-sdk`） |
| 生产目录中的测试替身类 | 1（`InMemoryRagVectorStore`） | 0 | **-1（已移至 `tests/helpers/`）** |
| 跨全仓累计 `git diff b6ddd9a` | — | 50 files changed | **+2,821 / -7,702（净 -4,881 行）** |

---

## 7. 测试结果

以下均为真实执行的命令与实际结果（未将受环境限制的命令标记为通过）：

| 验证项 | 执行命令 | 真实结果 |
| :--- | :--- | :--- |
| **TypeScript 类型检查（8/8 Workspaces）** | `for p in packages/agent-server packages/core-infra packages/client-sdk packages/shared-types packages/markdown-renderer apps/web apps/webview apps/cli; do bun run --cwd "$p" typecheck; done` | **通过**（8/8 全部 0 errors） |
| **Biome Lint** | `cd ts-stack && bun run lint` | **通过**（0 errors，60 warnings，43 infos，272 files checked） |
| **跨语言契约漂移检测** | `cd ts-stack && bun run contracts:check` | **通过**（exit code 0） |
| **TS 单元测试（`agent-server` + `client-sdk`）** | `cd ts-stack && bun test packages/agent-server/tests packages/client-sdk/tests` | **292 pass / 9 skip / 3 sandbox EPERM**（注：恢复 `readProjectSkillFile` 后 `matrix-capabilities.test.ts` 2/2 通过；剩余 3 个失败均为 macOS 沙箱限制 `@mastra/core/workspace` 执行 `realpath('/private')` 返回 `EPERM`，与 Phase 0 基线完全一致；9 个 skip 为需要真实 PostgreSQL/MLX/OpenCode 服务的集成测试） |
| **CLI 单元测试 + Smoke Tests** | `cd ts-stack && bun run --cwd apps/cli test` | **通过**（3/3 单测 + smoke tests 全部通过） |
| **应用生产构建（Web / WebView / CLI）** | `bun run --cwd apps/web build && bun run --cwd apps/webview build && bun run --cwd apps/cli build` | **通过**（Web 4670 modules、WebView SPA、CLI 独立二进制 `dist/matrix-agent` 均构建成功） |
| **Swift 单元测试（AgentCoreKit）** | `CLANG_MODULE_CACHE_PATH=/tmp/clang-cache swift test --package-path apple-stack/Packages/AgentCoreKit --disable-sandbox --cache-path /tmp/swiftpm-cache --config-path /tmp/swiftpm-config --security-path /tmp/swiftpm-sec` | **通过**（**40/40 tests passed**, 0 failures） |
| **Python 语法检查** | `python3 -m py_compile infra/mlx-embeddings/server.py && python3 -m py_compile infra/mlx-imagegen/server.py` | **通过** |
| **Shell 脚本语法检查** | `for file in infra/scripts/*.sh; do bash -n "$file" || exit 1; done` | **通过** |
| **macOS App 构建** | `swift build --package-path apple-stack/macOS-App` | **环境受限（未完成）**：SPM `WebViewBundlePlugin` 内部调用 `turbo`，沙箱无权读取 `/Users/itroger/Library/Application Support/com.vercel.cli/auth.json` 导致 prebuild 中断（WebView 构建本身已单独验证通过） |
| **iOS App 构建 / 真实 PostgreSQL + MLX + OpenCode 端到端测试** | — | **未在沙箱内执行**：受限于沙箱无网络/无本机后台守护进程访问权限，需在宿主机本地环境运行 |

---

## 8. 剩余问题与后续建议

1. **当前 Mastra (`1.89.0`) 版本能力限制与保留的兼容逻辑**：
   - `MatrixPgVector`：`@mastra/pg@1.40.0` 默认使用 2000 维上限的 `vector` 类型，且 `@mastra/memory` 建索引时未透传 `vectorType: "halfvec"`。后续 Mastra 支持 `halfvec` 配置透传后可移除该子类。
   - `MatrixTokenLimiter`：用于兜底 `1.89.0` 的 V2/V3 `execution-denied` tool-result 序列化兼容。升级 Mastra 后应复查是否可直接使用原生 `TokenLimiterProcessor`。
2. **未在沙箱中验证的真实运行环境**：
   - 宿主机 `swift build --package-path apple-stack/macOS-App` 及 iOS Xcode 构建。
   - 隔离测试库上的真实 PostgreSQL + pgvector 集成测试（`pgvector-integration.test.ts` / `postgres-store.test.ts`）。
   - 真实 `mlx_lm.server`（`:8080`）、`mlx-embeddings`（`:8081`）、`mlx-imagegen`（`:8082`）与 OpenCode 2.x 联调测试（`MATRIX_LIVE_MLX=1 MATRIX_LIVE_OPENCODE=1`），以及上述 3 个在宿主机非沙箱下运行的 `@mastra/core/workspace` `realpath` 用例。
3. **后续可继续原生化的方向**：
   - 当 Swift `AgentCoreKit` 完成剩余旧 OpenCode 文件/命令接口（`opencode/fs/{read,write}`、`sessions/:id/{command,skill}`）的统一迁移后，可进一步评估收敛 `opencode-routes.ts`。
   - `MatrixAgentNetworkEngine` 自定义 SSE 协议（`POST /network/stream`）与 `AgentNetworkStreamEvent` 契约已移除；Web 面板与 `client-sdk` 现直接消费 `@mastra/client-js` 原生 `agent.network()` 流（原生路由 `POST /api/mastra/agents/networkSupervisor/network`），仅保留专家列表与 `/network/run` 两个 Matrix 业务路由。
   - `@mastra/deployer-{cloudflare,netlify,vercel}` 目前作为可选部署器依赖保留在 `agent-server/package.json` 中；若未来确认纯本地部署，可将其改为按需动态加载或移出默认依赖。
