# Matrix-AI 全项目架构优化与重构任务

你是一名资深 AI Agent 架构师、TypeScript 全栈工程师、
Apple 原生应用工程师、PostgreSQL 数据库工程师及 MLX 推理优化工程师。

请对当前 Matrix-AI 项目进行系统性的架构审查、代码重构、
技术栈优化、性能优化和可靠性增强。

本任务要求直接修改项目代码、补充测试、执行验证并更新相关文档。

不要只输出分析报告或示例代码。
在完成架构分析后，继续执行实际重构任务。

整个任务按照阶段推进，每个阶段完成后执行验证，
确认没有引入回归问题，再进入下一阶段。

除非遇到真实的技术阻塞、破坏性操作或需要用户决定的重大架构变更，
否则不需要每个阶段等待用户确认。

---

# 一、项目背景

Matrix-AI 是一个基于 Mastra 构建的 Local-first AI Agent 系统。

项目主要面向 Apple Silicon、macOS 和 iOS，
同时支持 Web 和 CLI。

当前核心技术栈包括：

- Bun
- TypeScript
- Bun Workspaces
- Turborepo
- Hono
- Mastra
- MastraServer
- @mastra/client-js
- Vercel AI SDK
- PostgreSQL
- pgvector
- Drizzle ORM
- MLX
- mlx-lm
- mlx-vlm
- mlx-embeddings
- Python
- FastAPI
- OpenCode
- MCP
- React
- Vite
- Tailwind CSS
- Zustand
- Streamdown
- OpenTUI
- SolidJS
- Swift 6
- SwiftUI
- AppKit
- WKWebView
- Swift Package Manager
- JSON Schema
- Zod
- SSE
- WebSocket
- OpenTelemetry
- launchd

以上技术栈仅作为初始参考。

必须首先检查当前仓库的实际代码、依赖清单、
锁文件、安装版本和运行方式，以实际项目状态为准。

---

# 二、重构总体目标

本次重构需要实现以下目标：

1. 最大化使用 Mastra 原生能力。
2. 减少重复实现和无业务价值的抽象层。
3. 降低整个项目的代码复杂度和维护成本。
4. 提高本地 AI 推理性能及资源利用率。
5. 降低 Apple Silicon 统一内存占用。
6. 提高服务端可靠性及异常恢复能力。
7. 提高多端消息同步一致性。
8. 优化 PostgreSQL 和 pgvector 使用方式。
9. 优化 RAG 检索质量。
10. 提高客户端渲染性能。
11. 简化本地安装、启动、升级和部署流程。
12. 完善自动化测试、CI 和技术文档。
13. 保持现有业务功能和用户体验。
14. 保持 Local-first 产品定位。
15. 保持未来扩展能力，避免过度设计。

核心架构原则：

Mastra 管理通用 AI Agent 能力。
Matrix 管理产品业务能力及本地设备能力。
OpenCode 负责可选的编程执行能力。
MLX 负责 Apple 设备上的本地模型推理。
PostgreSQL 负责统一持久化。

---

# 三、必须遵守的架构规则

## 3.1 Mastra First

开始工作前，必须完整阅读根目录及相关子目录中的 AGENTS.md。

严格遵循以下要求：

1. 优先使用当前安装版本的 Mastra 原生能力。

2. 新增功能或替换实现前，检查：

   - Mastra 官方文档
   - 官方 API
   - 官方 SDK
   - 当前安装版本的 TypeScript 类型定义
   - 当前安装版本的源码和实际行为

3. 当官方最新文档与本地安装版本不一致时，
   以当前安装版本的实际能力为准。

4. Mastra 已经提供的功能，禁止重复实现同等能力。

5. 禁止创建仅转发 Mastra 方法的：

   - Engine
   - Manager
   - Service
   - Controller
   - Facade
   - Repository
   - Adapter

6. 优先直接使用：

   - Agent
   - Tools
   - Workflows
   - Memory
   - Storage
   - Vector
   - Processors
   - Scorers
   - MCP
   - Observability
   - Background Tasks
   - Schedules
   - Datasets

7. 优先使用 MastraServer 原生 HTTP API。

8. TypeScript 客户端优先使用 @mastra/client-js。

9. 自定义 API 仅用于 Matrix 特有的业务能力。

10. 自定义适配层必须具备明确的业务价值。

11. 禁止重新构建：

    - 独立 Agent Runtime
    - Agent Loop
    - Workflow Engine
    - 通用 Memory Engine
    - 通用 RAG Engine
    - 通用 Tool Runtime
    - 通用任务编排框架

12. 本地 MLX、OpenCode、Apple 系统能力通过
    Mastra 提供的扩展机制接入。

13. 测试替身必须位于测试目录。

14. 禁止在生产 src/ 中保留 Mock 模型、
    测试用内存向量数据库或其他测试替身。

15. 必须保留的自定义实现需要通过代码注释或设计说明，
    解释 Mastra 原生能力无法满足的具体原因。

16. 检查现有兼容逻辑是否已经被当前 Mastra 版本覆盖。
    只有通过测试验证原生实现满足要求后，才能删除兼容层。

17. 不允许以减少代码行数为目的删除必要的业务能力。

---

## 3.2 数据所有权

严格遵循以下数据所有权规则。

Matrix core-infra 管理：

- sessions
- messages
- approval_requests
- rag_documents
- push_devices

Mastra @mastra/pg 管理：

- Agent Memory
- Threads
- Resources
- Workflow Runs
- Workflow State
- Scores
- Datasets
- Schedules
- Observability
- Mastra 原生后台任务状态

禁止重复持久化 Mastra 已经管理的数据。

Matrix 可以维护实现多端展示、消息交付、
本地文件管理等产品功能所需的业务数据。

除非有明确必要性，否则不要新增数据库表。

禁止直接修改 Mastra 内部数据库表结构。

所有数据库变更必须通过可审查的迁移完成，
并提供兼容方案及回滚说明。

---

## 3.3 技术选型限制

保留以下核心技术栈：

- Mastra
- Bun
- Hono
- TypeScript
- PostgreSQL
- pgvector
- Drizzle ORM
- MLX
- Python
- React
- SwiftUI
- AppKit
- OpenTUI
- SolidJS

未经明确证据支持，不要引入以下技术：

- LangChain
- LangGraph
- CrewAI
- LlamaIndex
- Redis
- Kafka
- RabbitMQ
- Kubernetes
- Elasticsearch
- MongoDB
- 独立向量数据库
- Electron
- Tauri
- Next.js
- 新的 Agent 框架
- 新的通用任务调度框架

优先复用当前项目已经存在的依赖和基础设施。

任何新增依赖必须说明：

- 解决什么实际问题
- 当前已有依赖为什么无法解决
- 引入后的维护成本
- 对安装体积和运行性能的影响

禁止无目的地将所有依赖升级到最新版本。

---

# 四、阶段 0：建立当前架构与性能基线

在开始修改代码之前完成仓库审查。

## 4.1 检查项目

阅读并检查：

- AGENTS.md
- README.md
- REBUILD.md
- docs/
- contracts/
- ts-stack/
- apple-stack/
- infra/
- .github/workflows/
- 所有 package.json
- bun.lock
- turbo.json
- tsconfig 文件
- Swift Package.swift
- Python requirements.txt
- 数据库 Schema 和 migrations
- 本地启动脚本
- 模型管理脚本
- Mastra 注册入口
- 服务端启动入口

检查 git status，保留用户现有的未提交修改。

## 4.2 分析当前架构

建立以下内容：

1. 模块依赖关系。
2. 服务启动顺序。
3. Agent 消息完整调用链。
4. OpenCode 执行调用链。
5. Memory 写入与读取路径。
6. RAG 索引及检索路径。
7. Workflow 执行与状态保存路径。
8. SSE 事件传播路径。
9. Web、CLI、macOS、iOS 的状态管理路径。
10. 本地模型加载及释放路径。
11. 数据库连接池与数据所有权。
12. 图片、附件和文件资源生命周期。

## 4.3 建立质量基线

根据实际 package.json 和 CI 配置执行：

- 依赖检查
- Lint
- Typecheck
- 单元测试
- 集成测试
- TypeScript Build
- Swift Test
- Swift Build
- Contract Check
- Python 语法检查
- Shell 语法检查

记录重构前已经存在的失败项。

如果当前环境支持，记录：

- 服务启动耗时
- 服务空闲内存
- Web 构建产物体积
- Web 首屏加载体积
- 模型冷启动耗时
- 首 Token 延迟
- 推理 Tokens/s
- SSE 消息吞吐
- 数据库查询延迟
- RAG 检索延迟
- 长会话渲染性能

禁止编造无法实际测量的数据。

## 4.4 输出基线文档

创建或更新：

docs/refactor/00-baseline.md
docs/refactor/01-architecture-audit.md
docs/refactor/progress.md

记录当前架构、已发现问题、风险、测试基线和任务清单。

完成后直接进入阶段 1。

---

# 五、阶段 1：服务可靠性与运行成本优化

优先级：P0 / P1

## 5.1 修复排队消息持久化问题

重点检查：

- src/turns/turn-queue.ts
- src/routes/core-routes.ts
- src/turns/gateway.ts
- src/bus/sse-bus.ts
- core-infra 数据库实现

当前需要重点确认的问题：

服务端可能已经返回 HTTP 202，
但排队消息仍只存在于内存队列中。

服务重启可能导致已经接受的排队消息丢失。

要求：

1. 服务端返回成功接受响应前，
   确保必要的 Matrix 消息业务数据已经可靠持久化。

2. 优先复用现有 messages 表和业务状态字段。

3. 增加必要的请求幂等能力。

4. 保证同一会话的消息顺序。

5. 保留不同会话之间的合理并发。

6. 支持服务重启后的排队消息恢复。

7. 正确处理：

   - 用户取消
   - 重复发送
   - 网络重试
   - 服务异常退出
   - 会话删除
   - 消息截断
   - 重新生成
   - 审批等待
   - 多端同时发送

8. 优先检查 Mastra 原生后台任务及恢复能力。

9. 不要重复实现 Mastra Workflow Runtime。

10. 不允许在恢复时盲目重试已经执行过、
    或可能产生外部副作用的工具调用。

11. 对于无法确定执行结果的任务，
    保留明确的中断状态和用户恢复入口。

验收标准：

- 已接受的排队消息在服务重启后不会静默丢失。
- 重复提交同一请求不会创建重复业务消息。
- 正常发送、停止、重新生成行为保持兼容。
- 同一会话的消息顺序正确。
- 不重复执行有副作用的操作。
- 补充完整的自动化回归测试。

---

## 5.2 优化 SSE 断线重连与恢复

检查：

- SSEEventBus
- Last-Event-ID
- replay buffer
- ActiveStreamSnapshot
- client-sdk SSE reducer
- AgentCoreKit SSE 处理
- Web 与 CLI 状态同步

要求：

1. 保留现有 SSE 通信方式。
2. 验证断线重连正确性。
3. 支持重放窗口过期后的状态重新同步。
4. 正确识别服务实例重启。
5. 服务重启后允许客户端通过持久化消息恢复。
6. 避免重复消息、乱序消息和重复工具事件。
7. 限制事件缓存、订阅者及活动快照的内存占用。
8. 清理失效连接和订阅者。
9. 避免每个流式 Token 都写入 PostgreSQL。
10. 优先使用快照与增量事件结合的恢复方式。

补充测试：

- 正常断线重连
- 网络抖动
- 重复事件
- 事件序号缺失
- 重放窗口过期
- 服务端重启
- 多客户端同时订阅
- 长时间流式输出
- 用户取消任务

---

## 5.3 图片与附件资源优化

检查：

- infra/mlx-imagegen/server.py
- ImageGenProvider
- MCP 图片工具
- 图片消息结构
- SSE 事件
- Markdown Renderer
- WKWebView Bridge
- 数据库存储内容

当前需要确认图片 Base64 是否被重复传输、
复制或持久化。

目标：

将大图片默认传输方式逐步迁移为资源引用。

建议资源结构：

{
  "kind": "image",
  "assetId": "unique-id",
  "mimeType": "image/png",
  "width": 1024,
  "height": 1024,
  "thumbnailUrl": "/assets/id/thumb",
  "url": "/assets/id"
}

要求：

1. 图片原文件保存在本地受管理目录。
2. 消息优先保存资源引用与元数据。
3. 支持缩略图。
4. 原图按需加载。
5. 保留旧 Base64 消息兼容能力。
6. 支持 Web、macOS、iOS 当前已有的图片展示能力。
7. 正确处理远程客户端访问。
8. 不向客户端暴露任意本地文件读取能力。
9. 资源访问沿用现有权限和会话边界。
10. 提供资源生命周期和清理策略。
11. 不自动删除用户已有图片或附件。
12. 在所有相关客户端验证通过后，
    再调整 MLX_IMAGE_RETURN_BASE64 的默认行为。

量化对比重构前后的：

- 工具结果大小
- SSE 消息大小
- 数据库记录大小
- WebView Bridge 数据大小
- 图片加载延迟

---

## 5.4 Python 环境管理优化

将分散的 pip + requirements.txt 管理方式，
逐步迁移为 uv 管理。

优先考虑：

infra/
├── pyproject.toml
├── uv.lock
├── common/
├── mlx-embeddings/
├── mlx-imagegen/
└── scripts/

具体要求：

1. 检查当前 Python 版本和 MLX 依赖兼容性。
2. 明确 Python 版本范围。
3. 使用 pyproject.toml 管理依赖。
4. 使用 uv.lock 锁定可复现安装版本。
5. 使用独立虚拟环境。
6. 避免污染系统 Python。
7. 如果多个 MLX 服务依赖冲突，允许独立虚拟环境。
8. 更新 bootstrap、start、restart 和 launchd 配置。
9. 保留现有模型缓存目录。
10. 不重复下载已有模型权重。
11. 保留原环境的回退方案。
12. 验证所有 Python 服务能够正常启动。

不得在未完成验证前删除现有可用环境。

---

## 5.5 精简云部署依赖

检查：

- @mastra/deployer-cloudflare
- @mastra/deployer-netlify
- @mastra/deployer-vercel
- src/mastra/deployer.ts

项目主要运行在本地 Bun + Hono 环境。

要求：

1. 检查三个部署器的实际使用情况。
2. 检查静态导入对默认启动和构建的影响。
3. 优先将云部署依赖隔离到可选构建入口。
4. 明确未使用的依赖可以移除。
5. 仍在使用的部署能力应保留兼容性。
6. 默认本地启动不加载无关部署器。
7. 验证 Mastra Studio 和本地开发模式不受影响。

---

## 5.6 修正 CI 基础问题

检查 .github/workflows/ci.yml。

重点修复类似以下 Shell 检查：

bash -n infra/scripts/*.sh

改为逐文件检查：

for script in infra/scripts/*.sh; do
  bash -n "$script" || exit 1
done

同时检查：

- Python 服务测试覆盖。
- Swift Package 测试。
- iOS Simulator 编译。
- WebView 构建。
- 契约生成一致性。
- PostgreSQL 集成测试。
- Bun 版本一致性。

完成阶段 1 后执行完整回归验证，
更新 docs/refactor/progress.md。

---

# 六、阶段 2：Mastra 原生化与服务端架构收敛

优先级：P1

## 6.1 建立 Mastra 能力对照表

审查以下模块及相关实际实现：

- MatrixMemoryEngine
- MatrixEvalsEngine
- MatrixWorkflowEngine
- MatrixRagEngine
- MatrixGuardrailsEngine
- MatrixVoiceEngine
- MatrixMCPHub
- MastraEngine
- MatrixPgVector
- MatrixTokenLimiter
- MemoryBridge
- ModelRouter
- OpenCodeEngine

对每项自定义能力检查：

1. 当前职责。
2. 调用方。
3. Mastra 是否提供原生能力。
4. 当前安装版本是否实际支持。
5. 是否存在业务特有行为。
6. 是否存在历史兼容逻辑。
7. 是否可以删除。
8. 是否可以简化。
9. 是否需要保留。
10. 替换后的测试方法。

生成：

docs/refactor/02-mastra-capability-matrix.md

表格至少包含：

| 当前实现 | Mastra 原生能力 | 当前版本支持情况 |
| 替换策略 | 自定义保留原因 | 回归测试 |

---

## 6.2 清理无业务价值的 Engine 层

对于只做以下工作的封装优先删除：

- 简单参数透传
- 原生方法转发
- 无必要的返回值重新包装
- 重复的对象生命周期管理
- 重复的状态保存
- 重复的原生接口定义

当类同时包含 Matrix 业务逻辑和 Mastra 通用逻辑时：

1. 保留 Matrix 业务逻辑。
2. 提取必要的纯函数、业务 Tool 或 Processor。
3. 通用能力直接调用 Mastra。
4. 更新所有调用方。
5. 删除确认不再使用的旧代码。
6. 补充行为兼容性测试。

禁止仅将 Engine 改名为 Service 或 Manager。

不能以文件行数作为删除实现的唯一依据。

---

## 6.3 优化 Mastra 模块结构

在保持现有功能和合理依赖关系的基础上，
逐步向以下结构收敛：

agent-server/src/
├── app.ts
├── index.ts
├── mastra/
│   ├── index.ts
│   ├── agents/
│   ├── tools/
│   ├── workflows/
│   ├── processors/
│   ├── scorers/
│   ├── memory/
│   ├── mcp/
│   ├── rag/
│   └── observability/
├── sessions/
├── integrations/
│   ├── mlx/
│   ├── opencode/
│   └── apple/
├── routes/
├── approval/
├── streaming/
├── workspace/
└── security/

以上目录结构为目标参考。

不要为了目录形式进行无意义的大规模文件移动。

优先改善：

- 模块职责
- 依赖方向
- 循环依赖
- 测试隔离
- 配置与实现分离
- Mastra 原生对象注册方式

---

## 6.4 Workflow 重构

重点检查 mastra-workflows.ts。

要求：

1. 每个业务 Workflow 独立定义。
2. 优先使用 Mastra createWorkflow 和 createStep。
3. 复用原生并行、条件、映射、重试、暂停及恢复能力。
4. 工作流统一注册到 Mastra。
5. 使用 Mastra 原生持久化。
6. 避免自定义工作流执行状态机。
7. 避免重复维护 Workflow Run 数据。
8. 保留现有 Workflow ID 和必要接口兼容性。

---

## 6.5 Evals 与 Scorers 重构

重点检查 mastra-evals.ts。

要求：

1. 按评估类型拆分 Scorers。
2. 优先使用 @mastra/evals。
3. 使用 Mastra 原生 Scorer 注册能力。
4. 复用 Mastra Scores 和 Datasets 持久化。
5. 保留 Matrix 特有的模型路由及资源优先级。
6. 避免后台评估影响前台聊天。
7. 移除重复的评估运行和结果保存逻辑。

---

## 6.6 Memory 与 Vector 重构

检查：

- MatrixMemoryEngine
- MatrixPgVector
- MatrixTokenLimiter
- MemoryBridge
- PgVector
- PostgresStore

特别要求：

当前 @mastra/pg 类型定义可能已经提供 vectorType 配置，
包括 halfvec。

必须验证：

1. 显式创建索引时能否直接配置 halfvec。
2. Mastra Memory 自动创建索引时能否配置 halfvec。
3. 现有 2304 维向量索引是否兼容。
4. 是否仍需要 MatrixPgVector 子类。

如果原生能力完全覆盖，删除无必要继承。

如果不能覆盖，则保留最小兼容实现并说明原因。

对于 MatrixTokenLimiter：

1. 验证 tool-result 格式处理。
2. 验证 V2 和 V3 消息兼容。
3. 验证 execution-denied。
4. 验证旧会话消息。
5. 验证 Token 统计与上下文截断。

只有原生实现通过全部回归测试后才能删除兼容逻辑。

禁止因重构破坏现有 Memory、向量索引和历史数据。

---

## 6.7 MastraServer 与 API 收敛

检查所有自定义 API。

优先迁移以下能力到当前版本支持的 MastraServer 原生 API：

- Agents
- Workflows
- Workflow Runs
- Memory
- Datasets
- Scorers
- Scores
- Schedules
- Observability
- Logs
- Background Tasks

保留 Matrix 特有 API：

- Sessions
- Messages
- 多端 SSE
- 用户审批
- 本地模型管理
- 工作空间
- 本地文件与资源
- Apple 推送
- Matrix 特有配置
- OpenCode 特有能力

迁移前检查：

- 请求结构
- 响应结构
- 错误结构
- 权限语义
- 流式事件
- 版本兼容性
- Swift 客户端兼容性

同步修改 Web、CLI、macOS、iOS 的调用方。

禁止直接删除仍被客户端使用的接口。

---

## 6.8 TypeScript Client SDK 重构

重点检查：

ts-stack/packages/client-sdk/src/index.ts

优先使用 @mastra/client-js 处理原生能力。

建议按职责拆分：

client-sdk/src/
├── index.ts
├── client.ts
├── sessions.ts
├── messages.ts
├── approvals.ts
├── streaming.ts
├── workspace.ts
├── models.ts
├── assets.ts
└── reducers/

要求：

1. 避免重复封装 MastraClient。
2. Matrix 自定义客户端只处理 Matrix 业务。
3. 共享 Web 与 CLI 的 SSE Reducer。
4. 统一错误结构与取消信号。
5. 保留公共导出兼容性。
6. 不增加无意义的抽象层。

---

## 6.9 OpenCode 集成重构

明确职责边界。

Mastra 负责：

- 主 Agent
- 意图理解
- 推理
- 任务规划
- 工具调用
- Memory
- Workflows
- Agent Network
- 编程任务委派

OpenCode 负责：

- 可选的复杂编程任务执行
- 编程工具调用
- 代码修改
- 编程执行上下文

Matrix 负责：

- 工作空间管理
- 多端事件转换
- 审批交互
- 消息展示
- 生命周期同步

检查：

- opencode-engine.ts
- opencode-turn-runner.ts
- opencode-session-sync.ts
- opencode-session-lifecycle.ts
- delegate-opencode-tool.ts
- opencode-routes.ts

要求：

1. 删除经验证重复的会话编排。
2. 避免维护第二套主 Agent Loop。
3. 优先通过 Mastra Tool 委派 OpenCode。
4. 保留取消、审批、错误恢复和事件展示。
5. 保留现有编程工作流和代码工具。
6. 评估简单文件操作是否可以复用已有 Mastra Tools。
7. 不得在没有完整功能验证时移除 OpenCode。
8. 不得降低任务审批及工作空间隔离能力。

阶段 2 完成后执行全量回归测试。

---

# 七、阶段 3：MLX 推理与 RAG 性能优化

优先级：P1 / P2

## 7.1 本地模型统一资源管理

检查：

- MLXSerialQueue
- ModelRouter
- LocalMlxModelManager
- LocalMlxVlmManager
- EmbeddingProvider
- ImageGenProvider
- mlx-lm
- mlx-vlm
- mlx-embeddings
- mlx-imagegen
- PUP

分析所有本地推理请求是否共享合理的资源约束。

在现有实现上增加必要的：

- 统一内存预算
- 模型驻留策略
- 高内存任务互斥
- 队列优先级
- 排队超时
- 请求取消
- 空闲模型释放
- 模型切换去重
- 并发加载控制
- 排队状态观测

建议优先级：

1. 用户交互式聊天。
2. 用户主动编程任务。
3. 用户主动图片生成。
4. 用户主动 Embedding 和文档导入。
5. 后台 Memory 处理。
6. 后台 Evals。

具体策略根据实际硬件、资源占用和测试数据决定。

必须避免：

- 嵌套队列死锁。
- Agent 持有推理资源时再次申请相同资源。
- 高优先级任务长期阻塞。
- 后台任务永久饥饿。
- 模型重复加载。
- 频繁切换模型。
- 已取消任务继续占用资源。
- 云端推理被本地队列阻塞。

该模块仅负责 Apple 本地硬件资源控制，
不得演变为独立 Agent Runtime 或通用任务调度系统。

---

## 7.2 推理性能基准测试

建立可重复执行的本地推理 Benchmark。

指标包括：

- 模型冷启动时间
- 模型热启动时间
- 首 Token 延迟
- Tokens/s
- Prompt Processing Speed
- 内存峰值
- 模型切换时间
- 排队时间
- 图片生成时间
- Embedding 吞吐量
- 混合任务运行表现

覆盖场景：

- 单次聊天
- 连续聊天
- 长上下文
- 多会话
- 聊天与知识库导入同时运行
- 聊天与图片生成同时运行
- 聊天与后台 Evals 同时运行

根据实际测试结果优化资源配置。

不得编造性能提升值。

---

## 7.3 Embedding 模型与向量维度评估

当前项目使用约 2304 维向量。

建立真实或经过脱敏的检索评测数据集。

比较当前模型与环境中可用的候选模型。

候选方向：

- 当前 EmbeddingGemma
- Qwen Embedding 系列
- BGE 系列
- 其他支持 MLX 的多语言 Embedding 模型

测试内容：

- 中文知识库
- 英文知识库
- 中英文混合文本
- TypeScript 代码
- Swift 代码
- API 文档
- 文件路径
- 函数名
- 技术错误信息

评测指标：

- Recall@5
- Recall@10
- MRR
- nDCG
- 查询延迟
- 批量 Embedding 吞吐量
- 向量存储体积
- 索引构建时间
- 模型内存占用

禁止：

- 直接截断不支持降维的向量。
- 混用不同 Embedding 模型的向量空间。
- 直接覆盖现有生产索引。
- 未经评测直接替换默认 Embedding 模型。
- 为测试擅自下载大型模型权重。

如果需要切换模型：

1. 创建新的独立索引。
2. 重新生成 Embedding。
3. 验证新索引检索质量。
4. 保留旧索引回退能力。
5. 验证完成后再决定是否切换默认配置。

---

## 7.4 RAG 混合检索优化

检查 Mastra 当前安装版本的原生检索、
过滤、重排及向量检索能力。

评估以下组合：

- PostgreSQL 全文检索
- pgvector 语义检索
- 文件路径精确匹配
- 代码符号匹配
- 结果融合
- Reranking

优先使用原生能力。

对于 Matrix 特有的代码检索需求，
允许增加最小化的业务检索逻辑。

重点优化：

- 中英文混合检索。
- 代码标识符。
- 文件路径。
- 错误码。
- API 名称。
- 精确关键词。
- 重复分块。
- 分块上下文。
- 文档增量更新。

确保：

1. 不重复索引未发生变化的文件。
2. 不混合不同向量空间。
3. 模型不可用时明确报告降级状态。
4. Hash Embedding 与神经网络向量严格隔离。
5. 使用真实质量评测决定是否启用新检索策略。
6. 保留原有检索实现的回退路径。

---

## 7.5 PostgreSQL 性能优化

检查：

- 连接池数量与生命周期
- Drizzle 查询
- Mastra Storage 配置
- pgvector 索引
- 消息历史查询
- 分页策略
- N+1 查询
- 事务范围
- SSE 连接是否持有不必要数据库资源
- 会话列表查询
- RAG 元数据查询

优先通过实际查询计划和测试定位瓶颈。

要求：

1. 只增加有实际查询收益的索引。
2. 避免重复创建连接池。
3. 避免不必要的全量消息读取。
4. 长会话采用合理分页。
5. 避免频繁写入流式中间状态。
6. 不直接修改 Mastra 内部数据表。
7. 所有业务数据库修改提供迁移和回滚方案。

完成阶段 3 后输出实际性能对比报告。

---

# 八、阶段 4：Web、CLI 和 Apple 客户端重构

优先级：P2

## 8.1 Web 大型组件拆分

重点检查：

- MastraPanels.tsx
- Composer.tsx
- SettingsDialog.tsx
- Sidebar.tsx
- DiffInspector.tsx

按照业务职责拆分。

建议：

workbench/
├── composer/
│   ├── Composer.tsx
│   ├── AttachmentPicker.tsx
│   ├── ModelSelector.tsx
│   ├── VoiceInput.tsx
│   ├── CommandMenu.tsx
│   └── useComposer.ts
├── panels/
│   ├── MemoryPanel.tsx
│   ├── WorkflowPanel.tsx
│   ├── RagPanel.tsx
│   ├── NetworkPanel.tsx
│   ├── McpPanel.tsx
│   └── ObservabilityPanel.tsx
└── transcript/

要求：

1. 保持现有 UI 风格。
2. 保持交互行为。
3. 保持快捷键和输入功能。
4. 保持附件、语音、模型、指令及审批能力。
5. 不引入无必要的组件库。
6. 减少跨模块状态耦合。
7. 根据业务职责拆分，避免机械切割文件。

---

## 8.2 Web 性能优化

查看实际构建产物和性能分析结果。

评估：

- React.lazy
- 动态 import
- 按需加载管理面板
- Monaco 按需加载
- Mermaid 按需加载
- KaTeX 按需加载
- Shiki 语言按需加载
- Whisper 按需加载
- Web Worker 生命周期
- 长对话虚拟列表
- 消息增量更新
- 流式渲染批量更新
- 自动滚动策略
- React 重渲染范围

要求：

1. 输入框操作不触发整个历史消息列表重新渲染。
2. 流式输出尽量只更新必要的消息。
3. 历史消息避免重复 Markdown 解析。
4. 保持用户手动滚动位置。
5. 保持代码块、公式、图表和工具调用展示。
6. 长会话保持可用性。
7. 首屏不加载不必要的大型管理组件。

继续使用 Zustand 管理现有 UI 状态。

仅在确认存在明显重复的服务端缓存逻辑后，
再评估是否引入 TanStack Query。

---

## 8.3 共享 Markdown Renderer 优化

继续保留：

- React
- Streamdown
- Shiki
- KaTeX
- Mermaid
- WKWebView

确保 Web 和 WebView 共享渲染逻辑。

检查：

- Markdown 解析
- 流式文本更新
- 思考过程
- 工具调用
- 代码高亮
- 文件操作
- 图片资源
- 主题切换
- 长消息
- 内容高度变化

减少重复渲染与完整消息列表传递。

优先使用已有的增量更新协议。

禁止为不同客户端重复实现完整 Markdown 渲染器。

---

## 8.4 AgentCoreKit 重构

重点检查：

- OmniSessionStore.swift
- OmniAPIClient.swift
- Contracts.swift
- MarkdownWebBridge.swift
- ClaudeComposer.swift
- MatrixIOSWorkbenchView.swift

建议按职责拆分：

AgentCoreKit/
├── Networking/
├── Contracts/
├── Sessions/
├── Streaming/
├── Approvals/
├── Workspaces/
├── Attachments/
└── WebView/

要求：

1. 保留 Swift 6 Strict Concurrency。
2. 明确 MainActor 与后台任务边界。
3. 检查 Task 生命周期。
4. 检查 SSE 重连与取消。
5. 减少重复 DTO。
6. 减少 API 与 UI 直接耦合。
7. 保持 macOS 和 iOS 公共能力共享。
8. 不重复实现服务端业务状态机。
9. 优化 WKWebView 消息更新。
10. 保留原生系统体验。

不要迁移至 Electron 或 Tauri。

不要在没有实测收益的前提下替换现有 EventSource。

---

## 8.5 CLI 重构

重点检查：

- app-context.tsx
- PromptComposer.tsx
- HTTP 与 SSE 调用
- 会话切换
- 工具展示
- 终端渲染

要求：

1. 保留 OpenTUI 和 SolidJS。
2. 复用 client-sdk 与共享 SSE Reducer。
3. 减少重复业务状态管理。
4. 拆分输入框、会话、审批、工具展示职责。
5. 保持终端快捷键和交互行为。
6. 保持 Bun 独立二进制构建能力。
7. 验证长消息和高频流式输出。

---

## 8.6 跨语言协议优化

检查：

- contracts/schemas/
- contracts/codegen/
- shared-types
- GeneratedContracts.swift
- Contracts.swift
- OmniSSEEventSchema
- WebView Bridge 协议

要求：

1. JSON Schema 作为跨语言协议的重要统一来源。
2. 自动生成 TypeScript 和 Swift 可共享的数据结构。
3. 避免手写重复 DTO。
4. 保持协议版本兼容。
5. 保持生成物可重复构建。
6. 补充协议一致性检查。
7. 生成文件必须通过修改生成器或 Schema 更新。
8. 不要直接手工修改生成文件。

增加跨端测试样本。

使用同一套事件输入验证：

- Web
- CLI
- Swift

重点覆盖：

- message.created
- 流式文本
- reasoning
- tool call
- tool result
- approval
- queued turn
- cancellation
- error
- completed

事件名称以当前项目真实协议为准。

确保相同事件序列能够形成语义一致的最终消息状态。

---

# 九、阶段 5：依赖清理与工程质量收尾

## 9.1 依赖审查

检查所有：

- package.json
- bun.lock
- Swift Package.swift
- Python 依赖
- 可选部署依赖
- 测试依赖

清理：

- 确认未使用的依赖
- 重复依赖
- 不必要的直接依赖
- 已被原生能力覆盖的兼容包
- 不必要的运行时开发工具

注意：

动态 import、插件加载、构建工具、
原生模块和可选功能需要单独检查。

禁止仅凭静态扫描结果直接删除依赖。

---

## 9.2 清理历史实现

检查并清理：

- 已失效的 Engine 包装
- 无调用方的旧 API
- 重复类型定义
- 重复工具函数
- 已经迁移完成的兼容逻辑
- 无效配置项
- 无效环境变量
- 无用代码
- 生产环境测试替身
- 已经过时的文档

所有删除必须有明确的使用情况和兼容性依据。

不保留新旧两套完整实现长期并存。

---

## 9.3 完善 CI

确保 CI 能够覆盖：

- Bun 依赖安装
- Frozen Lockfile
- TypeScript Lint
- TypeScript Typecheck
- TypeScript Test
- TypeScript Build
- PostgreSQL Integration Test
- Contracts Check
- Python Tests
- Python 环境锁定检查
- Shell 语法检查
- Swift Tests
- macOS Build
- iOS Simulator Build
- WebView Bundle Build

高资源消耗的真实模型测试可以作为独立、
可选的本地 Benchmark，避免普通 CI 自动下载大型模型。

---

# 十、最终验收标准

所有重构必须符合以下标准。

## 10.1 架构验收

- Mastra 仍然是统一 Agent 编排核心。
- 没有新增独立 Agent Runtime。
- 没有新增通用 Workflow Engine。
- 没有新增通用 Memory Engine。
- 没有无业务价值的 Mastra 转发层。
- Mastra 原生能力优先使用。
- 自定义适配具备明确保留理由。
- Matrix 与 Mastra 数据所有权清晰。
- OpenCode 保持可选执行器定位。
- MLX 保持本地推理核心定位。
- 不引入无必要的外部基础设施。

## 10.2 功能验收

验证现有实际支持的功能：

- 普通聊天
- Code 模式
- 本地模型
- 云端模型
- 模型切换
- 流式输出
- 思考过程
- 工具调用
- MCP
- 用户审批
- 用户取消
- 消息排队
- 会话切换
- 会话恢复
- Memory
- Workflows
- RAG
- Evals
- Agent Network
- Observability
- 图片生成
- 图片编辑
- 语音输入
- 实时语音
- 文件与附件
- Web
- CLI
- macOS
- iOS
- Apple 推送

不得为了让测试通过而删除原有功能。

无法在当前环境验证的功能，必须明确标注未验证。

## 10.3 工程验收

根据仓库实际脚本执行对应命令。

示例：

cd ts-stack

bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run test
bun run build
bun run contracts:check

Swift：

swift test --package-path apple-stack/Packages/AgentCoreKit

swift build --package-path apple-stack/macOS-App

另外执行：

- PostgreSQL 集成测试
- Python 测试
- iOS Simulator 编译
- WebView Bundle 构建
- Shell 脚本逐文件检查
- git diff --check

以上命令根据实际工作目录和项目配置调整。

禁止通过以下方式掩盖错误：

- 删除失败测试
- 无理由跳过测试
- 大量增加 any
- 大量增加 ts-ignore
- 关闭严格类型检查
- 关闭 Swift Strict Concurrency
- 降低 Lint 规则
- 修改测试断言以迎合错误实现
- 捕获异常后静默忽略
- 使用 Mock 替代需要验证的生产实现

---

# 十一、执行过程要求

1. 先检查实际代码，再决定是否重构。

2. 每个阶段采用小批量、可回归的修改方式。

3. 优先修复具有明确证据的问题。

4. 不要一次性重写整个项目。

5. 不要随意更改现有 UI 风格和产品交互。

6. 不要覆盖用户已有的未提交修改。

7. 不要执行 git reset --hard。

8. 不要清空数据库。

9. 不要删除用户现有的模型权重和本地资源。

10. 不要读取或输出无关的 API Key、Token 和凭据。

11. 不要执行未经授权的生产数据迁移或破坏性操作。

12. 不要在未验证前移除现有可用的服务环境。

13. 不要擅自向远程仓库推送代码、发布版本或部署云服务。

14. 修改共享协议时同步检查所有客户端。

15. 修改数据库结构时提供兼容迁移与回滚方案。

16. 修改 Mastra 适配代码时增加原生能力回归测试。

17. 每个阶段结束后更新进度文件。

18. 如果某个优化经过验证没有收益、
    无法兼容或已经在当前版本中完成，应跳过并记录原因。

19. 遇到局部阻塞时，继续执行其他可以独立完成的任务。

20. 如果上下文不足，通过进度文档保存当前状态，
    下一次继续时从未完成的任务恢复。

---

# 十二、任务跟踪文档

在 docs/refactor/ 下维护：

docs/refactor/
├── 00-baseline.md
├── 01-architecture-audit.md
├── 02-mastra-capability-matrix.md
├── 03-reliability.md
├── 04-performance.md
├── 05-client-refactor.md
├── 06-migration-notes.md
├── 07-final-report.md
└── progress.md

progress.md 应包含任务清单：

## Phase 0 - 架构与测试基线

- [ ] 检查仓库与依赖
- [ ] 检查 Mastra 安装版本
- [ ] 建立架构基线
- [ ] 建立测试基线
- [ ] 建立性能基线

## Phase 1 - 可靠性

- [ ] 排队消息持久化
- [ ] 请求幂等
- [ ] 服务异常恢复
- [ ] SSE 重连与恢复
- [ ] 图片资源引用化
- [ ] Python uv 环境迁移
- [ ] 精简部署依赖
- [ ] 修复 CI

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

每个任务除完成状态外，还需记录：

- 修改文件
- 实际改动
- 验证命令
- 验证结果
- 已知风险
- 后续工作

只有代码修改与必要验证均已完成，
才允许将任务标记为完成。

---

# 十三、最终交付报告

完成重构后，输出以下内容：

## 1. 重构总体结果

- 已完成阶段
- 未完成阶段
- 阻塞项及原因
- 核心架构变化

## 2. Mastra 原生化结果

- 删除的重复实现
- 替换为原生能力的模块
- 保留的自定义适配及原因
- 尚未满足原生替换条件的兼容逻辑

## 3. 技术栈变化

| 原技术或实现 | 新技术或实现 | 替换原因 | 验证结果 |

## 4. 代码变化

- 修改文件数量
- 新增文件数量
- 删除文件数量
- 新增代码行数
- 删除代码行数
- 依赖变化
- 数据库迁移变化

## 5. 性能对比

| 指标 | 重构前 | 重构后 | 实际变化 |

包括能够真实测量的：

- 启动时间
- 内存占用
- 首 Token 延迟
- 推理速度
- 模型加载时间
- RAG 延迟
- Web 构建体积
- SSE 消息体积
- 图片传输体积
- 数据库查询耗时

没有测量的数据标记为未测量。

## 6. 测试结果

| 测试项目 | 测试数量 | 通过 | 失败 | 未执行原因 |

## 7. 迁移说明

- 新增环境变量
- 删除环境变量
- 数据库迁移
- Python 环境变化
- 服务启动方式
- API 兼容性
- 回滚方法

## 8. 最终架构图

使用 Mermaid 展示实际重构完成后的：

- 系统架构图
- 模块依赖图
- Agent 消息调用链
- 模型资源调度流程
- 数据持久化关系
- 多端同步流程

## 9. 剩余风险

明确说明：

- 当前无法验证的功能
- 需要真实设备验证的内容
- 需要真实模型验证的内容
- 仍需保留的技术债务
- 后续推荐优化方向

---

# 十四、开始执行

现在开始检查当前 Matrix-AI 仓库。

首先阅读 AGENTS.md 和项目实际代码，
建立架构与测试基线。

然后按照以下顺序持续执行：

Phase 0 → Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5

不要停留在分析阶段。

直接完成具备实施条件的代码重构、测试、
验证、依赖清理及文档更新。

在整个过程中始终坚持：

Mastra First
Local First
Native First
Single Source of Truth
最小必要抽象
明确数据所有权
可验证的性能优化
向后兼容
可恢复的渐进式重构

最终交付一个功能完整、架构清晰、资源高效、
易于维护的 Matrix-AI 项目。