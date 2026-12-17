# 重复封装清理与可选依赖隔离报告

日期：2026-12-17  
范围：`ts-stack/packages/agent-server`

## 1. 删除 `MatrixWorkflowEngine` 转发类

- 删除 `src/workflows/mastra-workflows.ts`（原 56 行纯转发类）。
- 工作流注册直接调用 `registerMatrixWorkflows({...})`；启动/恢复直接使用
  `startMastraWorkflow(mastra, ...)` / `resumeMastraWorkflow(mastra, ...)`。
- `MastraChatEngine`、`chat-tools.ts`、`background-tasks/mastra-background-tasks.ts`
  与 `runtime.ts` 不再持有或注入 `workflowEngine` 对象；工作流工具和后台任务
  执行器直接使用共享 `mastra` 实例。
- 业务工作流定义、Workflow ID 与原生 `/api/mastra/workflows/*` 行为保持不变。

## 2. 审计 `MatrixMemoryEngine` 通用 CRUD

移除了仅转发 `@mastra/memory` 的通用 CRUD 包装，调用方直接使用公开的
`engine.memory` 原生实例：

| 已移除方法 | 原生替代 |
| --- | --- |
| `getWorkingMemory` | `engine.memory.getWorkingMemory({ threadId, resourceId })` |
| `getWorkingMemoryTemplate` | `engine.memory.getWorkingMemoryTemplate({})` |
| `updateWorkingMemory` | `engine.memory.updateWorkingMemory({...})` |
| `listThreads` | `engine.memory.listThreads({...})` |
| `getThreadById` | `engine.memory.getThreadById({...})` |
| `deleteThread` | `engine.memory.deleteThread(threadId)`（调用方先按 `resourceId` 校验归属） |
| `settled` | `engine.memory.settled()` |

保留的均为 Matrix 业务策略或适配：`getMemoryCallOptions`、`buildInputProcessors`、
`saveContextNote`、`recallSemantic`、`listRecentMessages`、`syncThreadTitle`、
`truncateThreadMessages`、`listThreadMessages`、`summarizeThread`、`getStatus`、
`processOmStreamChunk`、`close`。`resourceId`、`memory`、`storage`、`vector`
继续公开供桥接层与诊断使用。

## 3. 收缩 `MatrixAgentNetworkEngine`

- 删除未被任何运行时路径使用的 `runNativeNetwork`（原生 `Agent.network()` 直接
  由共享 `mastra` 上的 `networkSupervisor` 提供）。
- 删除 `listSpecialists` / `getStudioAgents` 两个薄转发方法：专家列表改由
  `listNetworkSpecialists()` 提供，Studio 注册直接读取引擎共享的 `agents` 套件，
  确保只创建一份 specialist/supervisor 实例。
- 移除 `AgentNetworkDeps` 中从未使用的 `store` 依赖。
- 类只保留 `/network/run` 与 `network_collaborate` 所需的任务执行 + 评估聚合。

## 4. 审计 MCP Hub 重复实现

`src/mcp/mastra-mcp.ts` 收敛为单一工具注册表：

- 新增统一 `resolveTool()`，`getTool`、`getMastraTool`、`invokeTool` 不再各自
  重复解析 builtin/external 名称与分发。
- `describeBuiltinTool()` / `describeExternalTool()` 统一 `MCPToolDefinition` 构造，
  `listTools()` 与 `getTool()` 共用。
- `applyNativeToolPolicy()` 统一 `requireApproval` 与 `toModelOutput` 设置。
- `rebuildSafeNameLookup()` 统一 LLM 安全别名映射，删除注册/挂载/获取工具时
  多处分散写入。
- `collectActiveExternalConfigs()` 统一外部服务器挂载/卸载时的活动配置集合计算。
- 保留官方 `@mastra/mcp` `MCPServer` / `MCPClient` 托管与现有路由契约。

## 5. Mastra 原生 LSP 与自定义 LSP 对比

| 维度 | Mastra Workspace LSP（`@mastra/core/workspace`） | Matrix 自定义 `project_lsp` |
| --- | --- | --- |
| 入口 | `Workspace({ lsp: true | LSPConfig })` + `mastra_workspace_lsp_inspect`；编辑工具诊断 | `src/workspace/lsp.ts` + `lsp-worker.ts` 工具 `project_lsp` |
| 实现方式 | 通过 `SandboxProcessManager` 启动外部 language server 进程，JSON-RPC 客户端维护诊断缓存 | 进程内 Bun Worker 的 TypeScript `LanguageService`，仅加载显式传入的文件快照 |
| 依赖 | 可选 peer `vscode-jsonrpc`、`vscode-languageserver-protocol`，以及实际 language server 二进制（如 `typescript-language-server`） | 已安装的 `typescript` 与 `vscode-languageserver-protocol/browser`，无需外部语言服务器 |
| 能力 | 诊断、hover/definition 等位置检查，支持多语言自定义服务器 | 严格限制为 `definition` / `references` 两类 JS/TS 查询 |
| 安全边界 | 依赖 Workspace/Sandbox 配置与所装服务器的文件访问能力 | 每次请求 `checkedFile` 校验路径、拒绝符号链接/越界/敏感文件/超大文件，硬限制 31 个相关文件、2 MiB 总字节、10 s 超时与 80 条结果 |
| 当前可用性 | 项目未声明/启用 `vscode-jsonrpc` 可选 peer，且未安装 `typescript-language-server` 等 language server 二进制，无法作为默认本地路径依赖 | 已由 `tests/lsp.test.ts` 与 `coding-policy.test.ts` 完整覆盖 |

结论：保留自定义 `project_lsp` 作为零外部依赖、可预测的轻量 Code 工具边界；
不在默认 Workspace 中开启 `lsp`，避免隐式启动语言服务器。项目级/多语言语义分析仍
路由到 OpenCode（`delegate_opencode`）。`src/workspace/lsp.ts` 注释已同步记录该
对比与保留原因。

## 6. 统一流式消息转换

- 新增 `src/mastra/adapters/stream-chunks.ts`，将 Mastra `fullStream` chunk 统一
  归一化为 `MastraStreamEvent`（文本/推理增量、工具调用/结果/审批、step 起止、
  source/file/tripwire/error）。`MastraTurnStreamAdapter` 与 `network-runner.ts`
  共享同一转换实现，删除各自重复的 `part.payload.*` 解析。
- OpenCode 侧导出 `flattenOpenCodeToolContent()` 与
  `extractOpenCodeToolResult()`，`opencode-parts.ts` 权威消息映射与
  `opencode-turn-runner.ts` 实时 `session.tool.*` 事件共用同一内容扁平化逻辑；
  runner 中 4 处重复的权威/回退结果组装合并为 `buildTurnResult()`。
- 新增 `tests/stream-chunks.test.ts` 覆盖 Mastra chunk 与 OpenCode 工具结果转换。

## 7. 可选部署组件依赖隔离

- 将 `@mastra/deployer-cloudflare`、`@mastra/deployer-netlify`、
  `@mastra/deployer-vercel` 从 `dependencies` 移至
  `packages/agent-server/package.json` 的 `optionalDependencies`（并同步
  `bun.lock` 工作区条目）。
- `src/mastra/deployer.ts` 继续仅在 `MASTRA_DEPLOYER=vercel|cloudflare|netlify`
  时动态 `import()`；新增缺失包友好错误，明确提示安装对应可选包或设置
  `MASTRA_DEPLOYER=none`。
- 默认本地 Bun + Hono 启动与 `MASTRA_DEPLOYER=none` 不加载任何云端部署器。
