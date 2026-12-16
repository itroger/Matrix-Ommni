# 项目任务：Matrix-AI 全面 Mastra 原生化重构

你是一名精通 Mastra、TypeScript、Bun、Hono、AI SDK、
PostgreSQL、pgvector、SwiftUI 和 Apple MLX 的高级架构师。

请对当前 Matrix-AI 项目进行全面的架构审查与实际代码重构，
消除重复造轮子、过度封装、冗余代码和重复状态管理问题。

要求直接修改代码，完成测试与验证。
不要仅仅提供分析报告、示例代码或修改建议。

---

# 一、项目定位

Matrix-AI 是一个基于 Mastra 构建的本地优先 AI Agent 服务。

项目主要目标：

- Mastra 作为唯一核心 Agent Framework。
- Mastra 作为 Agent Runtime。
- Apple Silicon + MLX 提供本地模型推理。
- DeepSeek 提供云端推理。
- OpenCode 作为可选编程执行器。
- PostgreSQL + pgvector 提供持久化和向量检索。
- Web、CLI、macOS、iOS 共享同一个 Agent 服务。
- 通过 Mastra 扩展机制实现 Matrix 特有业务功能。

项目的核心价值在于本地 AI 能力、工具集成、多端体验和个人智能助手。

禁止将 Matrix-AI 发展为另一套独立通用 Agent Framework。

---

# 二、最高优先级架构原则

## 2.1 Mastra First

所有功能优先使用当前安装版本的 Mastra 原生能力。

实现或修改任何功能之前，必须检查：

1. 当前 package.json 和 bun.lock 锁定版本。
2. node_modules 中实际安装的 Mastra 类型定义。
3. Mastra 官方文档。
4. Mastra 官方源码及示例，必要时检查。
5. 当前项目已有实现和真实调用关系。

不得凭记忆假设 Mastra API 存在。

不得使用当前安装版本不存在的 API。

当官方最新文档与当前安装版本存在差异时，
优先以当前安装版本的实际能力为准。

不要为了完成重构而盲目升级 Mastra 或其他依赖。

## 2.2 禁止重复造轮子

Mastra 已经提供完整实现的能力，必须优先直接使用。

禁止重复实现：

- Agent Runtime
- Agent Loop
- Agent Execution Engine
- Tool Execution Engine
- Workflow Engine
- Memory Engine
- Vector Database
- RAG 基础算法
- 通用文档切分算法
- 通用 Rerank 算法
- Structured Output Framework
- 通用模型调用框架
- Agent Network Framework
- Background Task Framework
- Scheduler
- Durable Execution Framework
- Dataset Management Framework
- Evaluation Framework
- Event Framework
- Observability Framework
- MCP Client 或 Server 基础协议
- 通用 Agent 暂停与恢复框架

对于 Mastra 已经提供、但不能完全满足 Matrix 需求的能力，
只允许实现最小必要的业务差异。

## 2.3 禁止过度封装

禁止创建仅仅转发 Mastra API 的：

- Engine
- Manager
- Service
- Adapter
- Repository
- Factory
- Provider
- Registry

例如，禁止以下无实际业务价值的封装：

    async get(id) {
      return this.mastra.schedules.get(id);
    }

应该直接使用：

    await mastra.schedules.get(id);

仅当封装具备以下实际价值时才允许保留：

- Matrix 特有业务逻辑。
- 本地 MLX 模型管理。
- OpenCode 协议适配。
- Apple 客户端适配。
- 多端统一业务协议。
- 文件系统与工作区权限。
- 模型兼容性处理。
- 原生 API 无法覆盖的业务流程。
- 明确的数据转换或错误处理。
- 必要的资源生命周期管理。

不要为了抽象而抽象。

不要用一个新的 Service 替换原有 Engine，
却继续保留完全相同的转发逻辑。

---

# 三、执行前全面审查

首先完整检查项目目录：

- ts-stack/packages/agent-server
- ts-stack/packages/core-infra
- ts-stack/packages/client-sdk
- ts-stack/packages/shared-types
- ts-stack/packages/markdown-renderer
- ts-stack/apps/web
- ts-stack/apps/webview
- ts-stack/apps/cli
- apple-stack/Packages/AgentCoreKit
- apple-stack/macOS-App
- apple-stack/iOS-App
- contracts
- infra
- README.md
- .github/workflows

检查所有 AGENTS.md 和项目级开发规范。

记录当前 Git 工作区状态，保留用户已有修改。

建立重构前基准：

- TypeScript 类型检查。
- 单元测试。
- 契约一致性检查。
- 构建状态。
- Swift 测试。
- 依赖清单。
- 主要模块代码行数。
- Mastra 二次封装数量。
- 自定义 API 数量。
- 生产代码与测试代码调用关系。

对所有 MatrixXXXEngine、Manager、Service、
Provider 和 Adapter 进行逐一检查。

将每个模块分类：

A. 直接使用 Mastra 原生能力，保留。

B. 包含必要 Matrix 业务逻辑，精简并保留。

C. 仅对 Mastra API 进行转发，删除。

D. 重复实现 Mastra 已有能力，替换为原生实现。

E. 无生产调用、仅测试使用的冗余代码，
   确认没有外部契约后删除或移入测试目录。

F. 当前 Mastra 版本无法替代的必要兼容实现，
   保留并记录原因。

完成审查后立即按阶段执行代码修改。
不要停留在分析阶段等待用户确认。

---

# 四、重点重构任务

## 4.1 Agent 执行核心

重点检查：

ts-stack/packages/agent-server/src/engines/mastra-engine.ts

优先直接使用 Mastra：

- mastra.getAgent()
- agent.generate()
- agent.stream()
- structuredOutput
- 原生 Agent Tool Calling
- 原生审批与恢复
- 原生流式响应
- 原生 RequestContext
- 原生模型配置与动态模型能力

重点检查以下方法是否存在生产调用：

- generateStructured()
- streamStructured()
- streamVNext()

如果确认其只服务测试或重复 Mastra 原生 API，
删除相关冗余方法、参数类型、辅助函数和无效测试封装。

保留真正需要的业务逻辑：

- 当前会话选择。
- 本地模型与云端模型选择。
- MLX 资源调度。
- OpenCode 委派。
- 当前回合的取消。
- 客户端事件映射。
- Matrix 审批交互。
- 本地模型异常输出处理。

禁止自行重新实现 Mastra Agent 的模型与工具循环。

禁止为了兼容不同调用方式而维护多套等价的 Agent 执行管线。

---

## 4.2 Schedules

重点检查：

ts-stack/packages/agent-server/src/schedules/
mastra-schedules.ts

直接使用当前版本的 mastra.schedules。

清理以下无业务价值的重复包装：

- get()
- list()
- update()
- pause()
- resume()
- delete()
- triggerNow()
- createAgentSchedule()
- createWorkflowSchedule()

如果创建方法仅增加默认时区，
将其简化为配置或必要的参数构造逻辑。

保留：

- Matrix 默认时区。
- 调度生命周期事件。
- 实际业务定时任务定义。
- 必要的客户端状态汇总。

如果清理后 MatrixSchedulesEngine 不再具有独立价值，
删除整个类以及相关依赖注入。

禁止重新实现 cron 调度器。

---

## 4.3 Background Tasks

重点检查：

src/background-tasks/mastra-background-tasks.ts

优先使用：

- mastra.backgroundTaskManager
- Mastra 原生后台任务执行器
- Mastra 原生任务状态
- Mastra 原生取消与恢复能力
- Mastra 原生任务生命周期

清理重复任务管理、状态查询和纯转发方法。

保留 Matrix 实际注册的业务执行器，例如：

- 本地文档索引。
- RAG 重建。
- Matrix 特有异步任务。
- 本地模型相关后台任务。

避免重复维护 Mastra 已经持久化的任务状态。

---

## 4.4 Datasets

重点检查：

src/datasets/mastra-datasets.ts

直接使用 Mastra 原生 Dataset Manager、
Dataset Handle 和 Experiment API。

清理重复实现或纯转发的：

- createDataset()
- getDataset()
- getDatasetHandle()
- listDatasets()
- updateDataset()
- deleteDataset()
- addItem()
- addItems()
- listItems()
- deleteItem()
- listVersions()
- compareExperiments()

保留真正需要的数据转换、快照处理、
Matrix 特定实验配置和业务数据导入。

如果可以通过 Mastra 原生 API 完成，
删除对应 Matrix 自定义 API 和 SDK 方法，
同时迁移所有相关客户端调用。

---

## 4.5 Evals 与 Scorers

重点检查：

src/evals/mastra-evals.ts

当前文件约 1500 行，需要全面检查。

优先直接使用：

- @mastra/evals
- Mastra 原生预置 Scorers
- runEvals()
- Mastra Scorer Registry
- Mastra Dataset Experiments
- Mastra 原生评分存储与查询

清理只是返回原生评分器的工厂函数，例如：

- createToxicityScorer()
- createCompletenessScorer()
- createKeywordCoverageScorer()
- createTextualDifferenceScorer()
- createContentSimilarityScorer()

以及其他等价转发函数。

禁止重新实现 Mastra 已有的通用评分算法。

保留必要的 Matrix 自定义能力：

- 代码块有效性评分。
- 回答简洁度评分。
- 本地 MLX Judge 模型选择。
- Matrix 特定评价指标。
- 客户端真正使用的报告转换。

尽可能利用 Mastra 原生评估执行、
并发、结果管理和实验比较能力。

---

## 4.6 Workflows

重点检查：

src/workflows/
src/durable/
src/orchestration/
src/network/
src/harness/
src/semantic/

优先直接使用当前 Mastra 版本提供的：

- createWorkflow
- createStep
- Workflow Run
- suspend
- resume
- Agents
- Agent Network
- Durable Agent
- Agent Controller
- Background Tasks
- PubSub
- Signals
- Hooks
- Notifications
- Harness

检查以下类是否只是为了包装原生能力：

- MatrixWorkflowEngine
- MatrixEventedWorkflowsEngine
- MatrixDurableLoopEngine
- MatrixOrchestrationEngine
- MatrixAgentNetworkEngine
- MatrixMastraHarnessEngine
- MatrixSemanticEngine

删除无业务价值的中间层。

业务工作流直接定义为 Mastra Workflow。

业务步骤直接定义为 Mastra Step。

Agent 直接注册到 Mastra。

事件通过 Mastra 原生机制发布和订阅。

不要重新实现工作流运行状态机、
工作流持久化、重试机制或事件框架。

若现有模块仅用于展示 Mastra 能力，
且没有生产业务调用，评估是否迁移至示例或测试目录。

---

## 4.7 Memory 与数据库

重点检查：

src/memory/mastra-memory.ts
src/bridge/
packages/core-infra/src/memory/
packages/core-infra/src/db/
infra/postgres/

优先使用：

- @mastra/memory
- @mastra/pg
- PostgresStore
- PgVector
- Working Memory
- Observational Memory
- Semantic Recall
- Mastra Threads
- Mastra Messages
- Mastra Processors

检查 Matrix 与 Mastra 是否存在重复的：

- 消息存储。
- Thread 存储。
- 会话历史。
- Agent 执行状态。
- 记忆内容。
- 语义向量。
- 消息摘要。
- 消息删除与截断逻辑。
- Token 限制逻辑。

数据所有权原则：

Mastra 管理：

- Agent Threads
- Messages
- Working Memory
- Observational Memory
- Semantic Recall
- Agent 原生运行数据
- Workflow 原生运行数据

Matrix 管理：

- 客户端展示配置。
- 本地项目目录绑定。
- 设备信息。
- 本地模型偏好。
- OpenCode 会话映射。
- Matrix 特有业务元数据。

重点检查：

- MatrixTokenLimiter
- MatrixPgVector
- MatrixMemoryEngine
- MemoryBridge
- MatrixPostgresStore

如果原生能力能够完整覆盖自定义实现，
替换为原生实现。

对于 2304 维向量和 halfvec 兼容逻辑，
必须验证实际数据库和当前 Mastra 版本能力后再决定。

禁止造成已有会话、记忆、向量或用户数据丢失。

涉及数据库结构变化时：

- 提供版本化迁移。
- 提供回滚方案。
- 在隔离测试数据库验证。
- 保留既有数据兼容性。
- 不直接执行破坏性生产数据操作。
- 不得直接清空或重建用户现有数据库。

---

## 4.8 RAG

重点检查：

src/rag/mastra-rag.ts
packages/core-infra/src/memory/embedding-provider.ts
packages/core-infra/src/memory/pgvector-rag.ts

直接使用 Mastra 原生能力：

- MDocument
- 原生 Chunking
- PgVector
- 原生 Vector Query
- createVectorQueryTool
- createGraphRAGTool
- rerank
- rerankWithScorer
- 原生 GraphRAG
- 原生 Metadata Extraction

清理重复的：

- 向量索引基础实现。
- 内存向量数据库实现。
- 余弦相似度基础实现。
- 通用向量检索算法。
- 重复文档切分。
- 重复 Rerank。
- 重复 GraphRAG 查询流程。
- 重复 Tool 创建逻辑。

当前 InMemoryRagVectorStore 如果仅供测试，
优先使用官方可用测试实现。

没有合适官方实现时，
将最小必要测试替身移动至测试目录，
生产环境使用 Mastra PgVector。

保留 Matrix 独有业务能力：

- 本地知识库目录扫描。
- 文件路径权限。
- 文件类型过滤。
- 内容 Hash 去重。
- 文件来源记录。
- 本地 MLX Embedding 接入。
- 文档目录管理。
- 文档更新与删除。
- 模型变更后的重建索引。

同时修复以下数据一致性问题。

### Embedding 向量空间隔离

当前神经网络 Embedding 不可用时，
可能降级为 2304 维 Local Feature Hash。

禁止将不同语义空间向量写入同一有效索引。

必须：

- 记录 provider、model、dimensions 和必要版本信息。
- 普通文档写入与重建索引使用一致的降级保护。
- 查询向量与索引向量必须兼容。
- 神经网络服务不可用时，不污染原有神经向量索引。
- 显式 Hash 模式与神经 Embedding 模式隔离。
- 允许失败重试。
- 增加普通入库、检索和重建索引的回归测试。

### 文档与向量写入一致性

检查当前先更新文档元数据、
再删除旧向量并写入新向量的逻辑。

避免出现：

- 元数据更新成功但向量写入失败。
- 旧向量删除后新向量写入失败。
- Hash 去重导致失败文档无法重新入库。
- 删除向量异常被静默忽略。
- 索引与文档状态不一致。

优先使用 Mastra 和 PostgreSQL 已有能力解决。

必要时采用最小版本化写入或补偿机制，
保证旧的有效版本在新版本成功前仍然可用。

---

## 4.9 MCP 与 Tools

重点检查：

src/mcp/mastra-mcp.ts

优先使用：

- @mastra/mcp
- Mastra createTool
- Mastra 原生 Tool Registry
- Mastra 原生 MCP Client
- Mastra 原生 MCP Server
- Mastra 原生工具输入输出校验
- Mastra Tool Approval

删除重复的：

- MCP 协议实现。
- 通用工具注册机制。
- 通用工具执行循环。
- 已由 Mastra 完成的参数处理。
- 重复的工具状态管理。

保留 Matrix 实际业务工具：

- 本地文件访问。
- 工作区管理。
- 项目代码结构分析。
- AST 分析。
- LSP。
- 图片生成。
- 图片编辑。
- OpenCode 委派。
- 本地搜索。
- Matrix 特有工具。

业务工具尽可能直接通过 Mastra createTool 定义并注册。

不得降低现有工作区、文件路径、命令执行、
工具审批和用户授权的安全边界。

---

## 4.10 Approval

重点检查：

src/approval/gate.ts
src/engines/mastra-engine.ts
src/mcp/mastra-mcp.ts

Mastra 负责：

- requireApproval。
- 工具暂停。
- approveToolCall。
- declineToolCall。
- Agent 执行恢复。

Matrix 负责：

- 多客户端审批通知。
- 审批 UI。
- 会话级授权。
- 资源作用域授权。
- OpenCode 审批协议适配。
- 审批超时与客户端取消。

删除重复的 Agent 暂停与恢复实现。

保留现有权限校验、作用域限制、
授权有效期和取消行为。

必须提供审批成功、拒绝、超时、取消、
跨会话隔离及 OpenCode 审批相关回归测试。

---

## 4.11 Streaming 与 SSE

重点检查：

src/streaming/
src/bus/sse-bus.ts
src/turns/
src/engines/mastra-engine.ts

优先使用 Mastra 当前版本提供的：

- Agent.stream()
- fullStream
- 原生 Stream Chunk
- smoothStream
- AI SDK Stream Adapter
- createReplayStream
- Mastra Server Cache
- 原生流恢复能力

检查并合并重复的：

- 流式输出入口。
- Chunk 转换。
- Stream Registry。
- Replay 缓存。
- 流状态维护。
- 事件 ID 管理。
- 运行状态机。

注意区分：

Mastra 单个 Run 流回放，
与 Matrix 多客户端、多会话事件通知，
两者不一定具有完全相同的语义。

保留 Matrix 必要能力：

- 多客户端统一事件协议。
- 活跃会话同步。
- OpenCode 事件转换。
- 审批通知。
- 推送通知。
- 客户端断线重连。
- 本地模型输出退化检测。
- 用户停止与取消。

不要仅为了替换而删除现有客户端所依赖的事件机制。

优先验证是否可以直接基于 Mastra 原生流生成 Matrix 事件。

---

## 4.12 HTTP Server 与 API

重点检查：

src/app.ts
src/index.ts
src/routes/
src/mastra/

优先使用：

- @mastra/hono
- MastraServer
- Mastra 原生 API
- Mastra 原生 API Routes
- Mastra 原生认证与授权扩展能力
- Mastra 原生错误处理能力

建立完整路由清单：

- Mastra 原生路由。
- Matrix 自定义路由。
- 功能重复路由。
- 仅测试使用路由。
- 各客户端实际调用路由。

Mastra 原生接口满足需求时，
优先直接使用原生接口。

重点检查：

- Agent CRUD
- Agent Generate
- Agent Stream
- Workflow Run
- Workflow Status
- Memory Threads
- Memory Messages
- Scorers
- Datasets
- Experiments
- Schedules
- Background Tasks
- Observability
- Tools
- MCP

Matrix 自定义接口仅保留：

- 本地模型管理。
- 本地工作区。
- OpenCode 集成。
- 图片生成与资源管理。
- Apple Push。
- 多端业务会话。
- Matrix 特有审批交互。
- 原生接口无法覆盖的复合业务操作。

删除重复 API 前必须同步迁移所有调用方。

保留现有 Bearer Token 认证、
资源访问隔离和其他权限控制。

迁移到原生接口不得导致访问权限扩大。

---

## 4.13 Client SDK

重点检查：

ts-stack/packages/client-sdk/src/index.ts

当前文件约 1377 行。

优先直接使用：

@mastra/client-js

清理对 Mastra 已有客户端方法的重复 HTTP 封装。

包括但不限于：

- Agent 调用。
- Workflow 调用。
- Memory 查询。
- Dataset 管理。
- Evaluations。
- Schedules。
- Mastra 原生资源访问。

保留 Matrix 特有 API 的 SDK。

不得为了精简 SDK 而将重复 HTTP 请求散落到
Web、CLI 或其他 UI 组件中。

同时检查：

- Web 调用。
- CLI 调用。
- Swift AgentCoreKit 调用。
- macOS 调用。
- iOS 调用。
- SSE 事件映射。
- 类型和契约。

尽量保持对现有客户端的兼容。

---

## 4.14 Model Router 与 MLX

重点检查：

packages/core-infra/src/llm/
packages/agent-server/src/mlx/
infra/mlx-embeddings/
infra/mlx-imagegen/

优先使用 Mastra 和 AI SDK 提供的：

- Model Provider。
- OpenAI Compatible Provider。
- Dynamic Model。
- 模型调用参数。
- 原生 Streaming。
- 原生模型错误处理能力。

不得重新实现通用 LLM 调用框架。

必须保留：

- Apple MLX 推理。
- LocalMlxModelManager。
- LocalMlxVlmManager。
- MLXSerialQueue。
- 本地模型加载与卸载。
- 本地模型选择。
- MLX Embeddings。
- MLX ImageGen。
- DeepSeek 官方直连。
- 用户选择的本地或云端推理策略。

本次任务以 Mastra 原生化和代码精简为主。

不要额外开发一套新的大型模型调度框架。

不得未经用户选择将本地请求转发到云端。

---

## 4.15 依赖清理

检查所有 package.json、bun.lock 和实际 import。

重点检查：

- @mastra/deployer-cloudflare
- @mastra/deployer-netlify
- @mastra/deployer-vercel
- @mastra/voice-openai
- @mastra/voice-openai-realtime
- @mastra/otel-exporter
- @mastra/client-js
- @mastra/ai-sdk
- ai
- pg
- drizzle-orm

对于确认未使用的依赖，删除。

对于可选功能依赖，
优先考虑按需加载或独立模块。

保留真实使用的功能，
不得因为项目主要运行在本地，
就直接删除现有可选部署或语音功能。

禁止仅根据 package.json 判断未使用。

检查静态导入、动态导入、构建脚本、
配置入口及 Mastra CLI 使用情况。

不引入新的通用 Agent 框架。

不新增 Redis、Kafka、Qdrant、
Elasticsearch 或其他无关基础设施。

---

# 五、目标架构

最终架构应尽可能接近：

Matrix Clients
    ├── Web
    ├── CLI
    ├── macOS
    └── iOS
          ↓
Mastra Server + Matrix 必要业务 API
          ↓
Mastra
    ├── Agents
    ├── Tools
    ├── Workflows
    ├── Memory
    ├── Storage
    ├── Vectors
    ├── RAG
    ├── MCP
    ├── Processors
    ├── Scorers
    ├── Datasets
    ├── Schedules
    ├── Background Tasks
    ├── Observability
    └── Server
          ↓
Matrix 特有业务扩展
    ├── Apple MLX
    ├── DeepSeek
    ├── OpenCode
    ├── Local Filesystem
    ├── Workspace
    ├── Code Intelligence
    ├── Image Generation
    ├── Apple Push
    └── Local Permissions

Mastra 是唯一核心 Agent Framework。

不要在 Mastra 上方重新构建完整的 Matrix Framework。

---

# 六、推荐目录结构

在不影响功能和外部接口的情况下，
逐步简化 agent-server/src：

src/
├── index.ts
├── app.ts
├── mastra/
│   ├── index.ts
│   ├── agents/
│   ├── tools/
│   ├── workflows/
│   ├── processors/
│   ├── scorers/
│   ├── memory.ts
│   ├── storage.ts
│   ├── mcp.ts
│   ├── schedules.ts
│   └── observability.ts
├── local/
│   ├── mlx/
│   ├── imagegen/
│   └── workspace/
├── integrations/
│   ├── opencode/
│   └── apple/
├── services/
│   ├── approval.ts
│   ├── session.ts
│   ├── document-ingestion.ts
│   └── media.ts
├── routes/
└── events/

以上目录仅作为参考。

禁止为了满足目录结构而进行无意义文件移动。

优先消除重复职责、无效封装和未使用代码。

不要通过将大文件机械拆分成多个小文件，
掩盖原有的重复实现。

---

# 七、执行顺序

必须按照风险从低到高逐阶段执行。

## Phase 0 — 基准与审查

- 记录当前 Git 状态。
- 检查依赖版本。
- 运行现有测试。
- 建立原生能力对照表。
- 建立真实调用关系。
- 识别重复代码。

## Phase 1 — 删除无价值封装

- Schedules。
- Datasets。
- Evals 预置评分器包装。
- Structured Output 冗余入口。
- 未使用方法。
- 未使用类型。
- 测试专用生产代码。
- 无效辅助函数。

## Phase 2 — Mastra 核心原生化

- Agent Execution。
- Background Tasks。
- Workflows。
- Durable Execution。
- Orchestration。
- Agent Network。
- Harness。
- Guardrails。
- MCP。

## Phase 3 — Memory 和 RAG

- 数据所有权。
- 重复记忆逻辑。
- 原生向量存储。
- 原生检索。
- 原生 Rerank。
- Embedding 降级隔离。
- 文档与向量一致性。

## Phase 4 — 通信层原生化

- Streaming。
- Replay。
- SSE。
- HTTP API。
- Mastra Client。
- Client SDK。
- Web、CLI、Swift 客户端同步适配。

## Phase 5 — 工程清理

- 删除未使用依赖。
- 清理过期注释。
- 更新 README。
- 修正架构文档。
- 更新项目开发规范。
- 清理废弃文件。
- 完整回归测试。

每个阶段完成后：

1. 检查代码差异。
2. 运行相关测试。
3. 修复发现的问题。
4. 确认功能兼容。
5. 继续下一阶段。

不要每完成一个阶段就停止等待用户确认。

---

# 八、禁止事项

1. 禁止删除已有用户数据。

2. 禁止直接清空 PostgreSQL 数据库。

3. 禁止删除现有聊天记录、记忆或知识库。

4. 禁止破坏 OpenCode 功能。

5. 禁止破坏本地 MLX 服务。

6. 禁止删除仍有生产调用的业务能力。

7. 禁止降低现有权限和认证要求。

8. 禁止未经验证直接替换数据库结构。

9. 禁止盲目升级依赖。

10. 禁止使用大量 any、@ts-ignore 或类型断言
    掩盖编译错误。

11. 禁止通过删除有效测试来让测试通过。

12. 禁止通过跳过测试掩盖功能回归。

13. 禁止新增第二套 Agent Framework。

14. 禁止引入与本任务无关的新技术栈。

15. 禁止输出或提交 .env 中的敏感信息。

16. 禁止覆盖用户已有的未提交修改。

17. 禁止执行 git reset --hard。

18. 未经用户要求，不执行 git push。

19. 无法确认原生能力是否完全等价时，
    保留必要实现并记录具体原因。

20. 不要为了追求减少代码行数而牺牲功能、
    可维护性、安全性和正确性。

---

# 九、测试与验证要求

根据项目实际 package.json 和 CI 配置执行验证。

至少执行：

    cd ts-stack
    bun run typecheck
    bun run test
    bun run lint
    bun run build
    bun run contracts:check

检查 Swift：

    swift test --package-path apple-stack/Packages/AgentCoreKit

检查 macOS：

    swift build --package-path apple-stack/macOS-App

根据项目实际工程配置验证 iOS 构建。

检查 Python：

    python3 -m py_compile infra/mlx-embeddings/server.py
    python3 -m py_compile infra/mlx-imagegen/server.py

检查 Shell 脚本：

    for file in infra/scripts/*.sh; do
      bash -n "$file" || exit 1
    done

使用隔离测试数据库运行 PostgreSQL 和 pgvector 集成测试。

需要真实服务的测试，
优先使用现有已配置的本地测试环境，
不得影响用户正在使用的会话或数据库。

重点验证：

- 普通聊天。
- Code 模式。
- 本地 MLX 推理。
- 云端模型选择。
- OpenCode 委派。
- 同一会话切换 Chat 和 Code。
- Streaming。
- SSE 断线重连。
- 取消生成。
- 工具调用。
- 工具审批。
- Memory 持久化。
- Working Memory。
- Observational Memory。
- RAG 文档入库。
- RAG 查询。
- GraphRAG。
- Embedding 降级。
- 文档更新失败恢复。
- Workflows。
- Schedules。
- Background Tasks。
- Datasets。
- Evals。
- MCP。
- 图片生成接口。
- TypeScript 与 Swift 契约一致性。

真实环境无法执行的测试，
必须明确列出原因及未验证范围。

不得将未执行的测试标记为通过。

---

# 十、更新项目长期开发规范

在仓库根目录创建或更新 AGENTS.md。

保留已有有效规范，
补充 Mastra First 长期开发约束。

必须明确：

- Mastra 为唯一核心 Agent Framework。
- 新功能优先检查 Mastra 原生能力。
- 禁止重复实现 Mastra 已有功能。
- 禁止无实际价值的 Engine 和 Manager。
- 优先使用 MastraServer。
- TypeScript 客户端优先使用 MastraClient。
- 优先使用 Mastra 原生 Memory、Workflow、Tools。
- Matrix 只维护必要业务扩展。
- 数据所有权明确。
- 测试替身与生产实现隔离。
- 每次 Mastra 升级后检查可删除的兼容代码。
- 新增自定义实现必须说明原生能力无法满足的具体原因。

同时更新 README.md，
确保架构、依赖、模型服务和实际源码一致。

特别检查 ImageGen 当前使用的 mlx-vlm Flux3 Pipeline，
修正已经过时的 mflux 描述。

---

# 十一、完成标准

本次重构必须达到以下目标：

1. Mastra 原生能力得到最大程度直接复用。

2. 删除确认无价值的纯转发封装。

3. 删除没有生产调用的冗余能力入口。

4. 不再维护与 Mastra 等价的通用框架层。

5. Matrix 特有业务逻辑得到完整保留。

6. Mastra 对业务功能的注册与使用更加直接。

7. Agent Server 启动和依赖关系更加清晰。

8. 自定义 HTTP API 仅保留必要业务能力。

9. 避免重复存储 Mastra 已经管理的数据。

10. 修复确认存在的 RAG 数据一致性问题。

11. 所有可执行的相关测试完成验证。

12. 不新增类型检查、构建与测试失败。

13. 不破坏 Web、CLI、macOS、iOS 客户端兼容性。

14. README 和 AGENTS.md 与重构后的实际架构一致。

不设置强制删除代码行数或删除文件数量指标。

以实际减少重复职责和维护成本为验收依据。

---

# 十二、最终交付报告

完成全部修改后，生成：

docs/mastra-native-refactor-report.md

报告必须包含：

## 1. 重构前后架构对比

使用 Mermaid 绘制架构图。

## 2. Mastra 原生能力替换清单

表格列出：

- 原文件。
- 原方法或类。
- 重复问题。
- 替换使用的 Mastra 原生 API。
- 修改结果。

## 3. 删除内容

列出：

- 删除的文件。
- 删除的类。
- 删除的方法。
- 删除的 API。
- 删除的依赖。
- 删除的重复类型。

## 4. 保留的自定义能力

逐项说明：

- 为什么 Mastra 原生实现不能完全满足需求。
- Matrix 自定义逻辑具体承担什么职责。

## 5. 数据库变化

说明：

- 数据所有权变化。
- 是否存在 Migration。
- 数据兼容策略。
- 回滚方式。

## 6. 量化对比

统计实际修改前后的：

- 生产代码行数。
- Engine 类数量。
- 纯转发方法数量。
- 自定义 API 数量。
- 直接依赖数量。
- 重复实现数量。
- 测试数量及通过情况。

## 7. 测试结果

列出真实执行命令和结果。

## 8. 剩余问题

明确列出：

- 未完成事项。
- 当前 Mastra 版本能力限制。
- 保留的兼容逻辑。
- 未验证的真实运行环境。
- 后续可以继续原生化的模块。

---

# 十三、开始执行

现在开始完整检查项目并实施重构。

请直接操作当前仓库，按照上述阶段持续执行，
完成代码修改、测试、回归验证和文档更新。

遇到测试失败时主动定位并修复。

可并行分析彼此独立的模块，
但必须协调共享接口和文件修改，
避免不同重构任务互相覆盖。

不要只提交分析报告。

不要仅仅给出重构计划。

不要在完成单个阶段后停止。

不要以新增抽象层的方式解决过度封装问题。

最终目标：

让 Matrix-AI 成为一个充分发挥 Mastra 原生能力、
代码精简、职责清晰、稳定可靠的本地 AI Agent 应用。