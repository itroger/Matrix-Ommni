# 第四阶段：收敛产品协议

> 更新日期：2026-12-17
> 范围：自定义 HTTP API 审查、`@mastra/client-js` 直接使用、SSE 协议去重、Memory 与 UI 历史一致性、OpenCode 原生会话产品需求。

## 1. 自定义 HTTP API 审查

### 1.1 边界原则

1. `@mastra/hono` `MastraServer` 原生端点（`{MASTRA_API_PREFIX}/*`，默认 `/api/mastra/*`）拥有通用 Agent 能力：
   Agents、Workflows / Runs、Memory、Voice STT/TTS/Speakers、Scores、Datasets、Schedules、Observability Traces。
2. Matrix 业务端点统一位于 `{MASTRA_API_PREFIX}/matrix/*`（默认 `/api/mastra/matrix/*`），只保留 Mastra 原生未覆盖的产品能力。
3. 不得删除仍被 Web / CLI / macOS / iOS 或 Contracts / OpenAPI 使用的接口；历史接口以兼容别名保留时需在本文件登记。

### 1.2 路由清单与结论

| 路由族 | 路径（相对 `/api/mastra/matrix`） | 结论 | 说明 |
| --- | --- | --- | --- |
| 健康与模型目录 | `GET /health`（根路径）、`GET /models` | 保留（Matrix 业务） | 聚合 PostgreSQL / MLX / VLM / OpenCode / ImageGen 健康状态与本地模型目录，不属于 Mastra 通用 API。 |
| 会话与消息 | `sessions`、`sessions/:id`、`sessions/:id/mode`、`sessions/:id/messages`、`sessions/:id/abort`、`sessions/:id/truncate` | 保留（核心业务） | 多端统一会话、持久化排队、幂等发送、条件取消、截断同步；不重复实现 Mastra Memory 存储。 |
| 多端 SSE | `events`、`sessions/:id/events` | 保留（核心业务） | 统一跨端事件总线，含 `serverInstanceId`、`Last-Event-ID` 重放、`ActiveStreamSnapshot`。 |
| 审批与表单 | `approvals/pending`、`approvals/:id/decision`、`sessions/:id/forms/*` | 保留（核心业务） | 跨端人工审批、OpenCode 表单交互。 |
| 工作区与能力发现 | `workspaces`、`workspaces/pick`、`capabilities/*`、`mcp/tools`、`mcp/servers`、`chat/workspace/skills`、`logs`、`logs/tail` | 保留（本机能力） | 受 `OMNI_WORKSPACE_ROOTS` 与敏感文件规则保护；`capabilities/*` 是 Web/CLI/Swift 的本地项目发现规范路径。 |
| 本地资源与推送 | `assets/:assetId(/*)`、`push/device-token` | 保留（本机能力） | 受控图片资源与 APNs 设备注册。 |
| RAG | `rag/documents`、`rag/ingest`、`rag/query`、`rag/documents/:id`、`rag/reindex` | 保留（Matrix 业务） | 底层使用 `@mastra/rag` + pgvector；包含工作区边界、版本替换与增量去重业务规则。 |
| Agent Network | `network/agents`、`network/run` | `agents` 保留；`run` 为遗留兼容接口 | 列表为 UI 专家名册；非流式 `network/run` 仅为 Swift / 历史客户端兼容保留，规范流式路径是原生 `POST /api/mastra/agents/networkSupervisor/network`（`@mastra/client-js` `agent.network()`）。 |
| Evals / 观测 | `evals`、`observability/summary` | 保留（聚合/配置） | `evals` 是 Matrix 复合评分与运行记录摘要，底层 Scores 写入 Mastra 原生 `scores`；`observability/summary` 返回 OTel 配置而非 Trace 数据（Traces 走原生 `/api/mastra/observability/traces`）。 |
| 语音 | `voice/status`、`voice/realtime`（WS） | 保留（配置/实时扩展） | STT/TTS 本身走原生 `/api/mastra/agents/matrixChat/voice/*`；自定义端点仅提供状态聚合与实时语音 WS。 |
| OpenCode 能力与原生操作 | `opencode/mcp`、`opencode/commands`、`opencode/skills`、`opencode/references`、`opencode/fs/*`、`sessions/:id/command`、`sessions/:id/skill` | 保留；发现类中 `capabilities/*` 为规范路径 | `opencode/mcp`、`opencode/fs/read|write`、原生 command/skill 路由仍被客户端/契约使用；`opencode/commands|skills|references|fs/find|fs/list` 与 `capabilities/*` 功能重叠，保留为 OpenCode 桥接兼容别名，新客户端应优先使用 `capabilities/*`。 |
| Studio 信息 | `mastra/studio/info` | 保留（诊断） | 仅返回 MastraServer 挂载信息。 |

### 1.3 审查结果

- 未发现自定义路由重复实现 Agents / Workflows / Memory / Scores / Datasets / Schedules / Observability 原生 API。
- 原 `mastra-om-events.ts` 注释中声称的 `{MASTRA_API_PREFIX}/matrix/memory/om/events` 端点并未注册，已修正为“仅保留 `getSnapshot()` 诊断/测试读取”，避免文档与实现漂移。
- `network/run` 与 OpenCode 发现类别名暂不删除：OpenAPI / Swift 与现有桥接测试仍依赖，按“禁止直接删除仍被客户端使用的接口”保留并在上表标注规范替代路径。
- 安全边界保持：全部 `/api/mastra/matrix/*` 走 Host / Origin / Bearer 校验；工作区、资产、日志、RAG、OpenCode 文件操作继续复用统一白名单与敏感文件拦截。

---

## 2. 官方 `@mastra/client-js` 直接使用

- `OmniClient.getMastraClient()` 返回带 Bearer 认证与 `apiPrefix: /api/mastra` 的官方 `MastraClient`；`createMatrixMastraClient()` 也直接导出供独立调用。
- Web 管理面板改为直接调用官方客户端或基于官方客户端的薄映射函数：
  - `MemoryPanel`：`getWorkingMemory()` / `updateWorkingMemory()` / `searchMemory()`。
  - `WorkflowPanel`：列表走 `listWorkflows()` 映射；运行/恢复走 `client-sdk/workflows.ts` 对官方 `getWorkflow().createRun().stream()/resumeStream()` 的流式聚合。
  - `NetworkPanel`：直接向 `streamNetworkTask(client.getMastraClient(), ...)` 传入官方客户端，内部调用 `agent.network()`。
  - `VoicePanel` / `use-mastra-voice`：直接使用 `transcribeAudio(mastraClient, ...)` / `synthesizeSpeech(mastraClient, ...)` 调用官方 `agent.voice.listen/speak`。
- `OmniClient` 原同名便捷方法保留以维持 100% 公共导出兼容，但不再包含独立的 Mastra 协议实现，只委托官方客户端与上述共享函数。
- macOS / iOS 通过 Swift OpenAPI Generator 直接调用原生 `/api/mastra/memory/*`、`/api/mastra/workflows/*` 等端点，本阶段未引入手写重复 DTO。

---

## 3. 减少 SSE 消息重复转换

1. **取消客户端重复投影 `content`**：`message.completed` 契约新增可选 `content`（权威扁平文本）。服务端统一终结器 `finalizeAndPersistAssistantTurn` 与中断终结器 `finalize-stopped-turn` 现在始终发送 `content`；TS 共享 Reducer 与 Swift `OmniSSEClient` 优先读取 `content`，仅在连接旧服务端缺失字段时才从 `parts` 回退投影。
2. **合并服务端快照转换重复实现**：`finalize-stopped-turn.ts` 与 `finalize-errored-turn.ts` 原先各自把 `ActiveStreamSnapshot` 的 reasoning/tools/text 重新拼装为 `TranscriptPart[]`，现统一收敛到 `engines/assistant-parts.ts` 的 `buildFinalizedSnapshotParts()`，两条路径共享同一转换与 running-tool 收尾规则。
3. **保持兼容**：`ActiveStreamSnapshot` 仍同时包含 `parts` 与扁平 `content/reasoning/tools`，供 Swift/旧客户端断线恢复；`message.completed` 的 `parts`、`reasoning` 字段与跨端夹具保持兼容。
4. 契约变更通过 `bun contracts/codegen/generate.ts` 同步生成 TS / Swift，不手改生成文件。

---

## 4. Memory 与 UI 历史一致性

### 4.1 数据权威边界

- `@mastra/memory`（`@mastra/pg` 存储）：模型上下文、Working Memory、Semantic Recall、Observational Memory。
- `MatrixPostgresStore`（`messages` 表）：产品 UI 历史、附件、审批/中断/错误展示与多端同步。
- `sessions.id` 与 `sessions.mastraThreadId` 创建时 1:1 对齐；所有 Memory 生命周期操作必须使用 `mastraThreadId || sessionId`，不得假设二者永远相等。

### 4.2 本阶段修复与验证

- `PATCH /sessions/:id` 重命名同步 Mastra thread 标题、`DELETE /sessions/:id` 删除 Mastra thread 时统一使用 `session.mastraThreadId || session.id`（此前硬编码 `sessionId`）。
- `MemoryBridge` 写入模式切换摘要时优先使用会话的 `mastraThreadId`。
- `MatrixMemoryEngine.truncateThreadMessages` 区分“对话消息”与 `saveContextNote` 写入的记忆注释（`metadata.matrixKind`）：UI 截断只按产品 `messages` 计数裁剪对话消息，保留记忆注释，避免注释导致截断位置漂移或误删。
- 新增 `MatrixMemoryEngine.listThreadMessages()` 只读检查接口。
- 回归测试 `mastra-memory.test.ts` 覆盖：
  - 两轮 Agent 生成后 Mastra thread 中 user/assistant 顺序与内容与产品 UI 行完全一致；
  - `getMemoryCallOptions` 对显式 `mastraThreadId` 与回退 `session.id` 的处理；
  - 写入 context note 后按 UI 计数截断 2 条，只删除对应对话轮次且保留记忆注释。
- 已知边界：显式 OpenCode 原生 command/skill 回合不写入 Mastra thread；切回 Chat 时由 `MemoryBridge` 生成摘要 context note，UI 历史仍以 Matrix `messages` 为准。

---

## 5. OpenCode 原生会话产品需求

### 5.1 产品定位

- **普通 Chat / Code 回合统一由 Mastra 主循环处理**（`MastraChatEngine` + `@mastra/memory`）；Code 模式使用 Mastra Coding Agent / Workspace，不允许维护第二套主 Agent Loop。
- **OpenCode 仅作为可选专业编程执行器**：
  - 重度跨文件编程任务通过 Mastra Tools（`delegate_opencode` / `opencode_command` / `opencode_skill`）委派，使用一次性临时会话，任务结束立即清理，绝不写入 `sessions.opencodeSessionId`。
  - 仅当用户显式调用 OpenCode 原生能力（`POST /sessions/:id/command` 或 `POST /sessions/:id/skill` 且 `resume: true`）时才创建/复用持久化 OpenCode 原生会话。

### 5.2 持久化原生会话契约

| 维度 | 产品要求 | 当前实现 |
| --- | --- | --- |
| 绑定关系 | 一个 Matrix session 至多绑定一个持久化 OpenCode 会话（`sessions.opencodeSessionId`） | `ensurePersistentRemoteSession` + `updateOpenCodeSessionId` |
| 创建时机 | 仅显式原生 command / skill resume；普通 Code 消息与工具委派不得创建 | `OPENCODE_SESSION_LIFECYCLE_POLICY`、一次性 `createEphemeralTaskSession` |
| 标题同步 | 重命名 Matrix 会话时尽力同步远端标题 | `syncSessionTitle` |
| 删除同步 | 删除 Matrix 会话时尽力删除远端会话 | `removeRemoteSession` |
| 截断/撤回 | 撤回 Matrix 消息时同步 revert 远端到对应用户轮数，失败则保持 Matrix 历史不变并返回 502 | `planTranscriptTruncationSync` + `revertRemoteToUserTurnCount` |
| 记忆桥接 | 仅将 `metadata.engine === "opencode"` 的外部原生回合蒸馏为 `@mastra/memory` context note；普通 Mastra Code 回合不重复同步 | `MemoryBridge.syncOnModeSwitch` |
| 审批与表单 | 权限请求走统一 `ApprovalGate`，问题表单通过统一 SSE/表单端点回复；禁止静默降级 | `opencode-turn-runner`、`opencode-forms` |
| 离线与开关 | OpenCode 不可用/被 `OPENCODE_ENABLED=false` 禁用时显式报错或 503，不静默回退到其他执行器 | `opencode-engine-no-fallback`、路由门禁 |
| 并发 | 同一 Matrix session 同时只允许一个回合（由 `SessionTurnQueue` 保证），原生操作同样入队 | `sessions/:id/command|skill` 使用 `turns.enqueueCustom` |
| 历史权威 | 产品 UI 历史以 Matrix `messages` 为准；远端 OpenCode 仅作为执行上下文，不反向覆盖 UI 历史 | 统一 `finalizeAndPersistAssistantTurn` |

### 5.3 非目标

- 不镜像/嵌入 OpenCode TUI，不提供外部 OpenCode 会话浏览或导入。
- 不允许浏览器/客户端直连 OpenCode Serve；所有原生调用经由 Agent Server 鉴权、工作区隔离与审批门禁。
- 不将 OpenCode 作为第二套长期记忆或产品消息存储。
- 不在未完成跨端功能验证前移除当前 OpenCode 委派、命令/技能与表单能力。
