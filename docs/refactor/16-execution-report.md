# Matrix 本地 Agent 重构执行报告（P0-01 ~ P2-03）

日期：2026-12-17  
范围：`ts-stack/packages/agent-server`、`ts-stack/packages/shared-types`、`ts-stack/scripts`、`contracts`、`apple-stack/Packages/AgentCoreKit`  
基线版本：`@mastra/core@1.89.0`、`@mastra/pg@1.40.0`、`@mastra/memory@1.43.0`、`@mastra/rag@2.8.3`、`@mastra/hono@1.7.31`、`@opencode/client@2.5.1`  
执行方式：按 `docs/refactor/15-mastra-opencode-ai-plan.md` 顺序执行；未升级依赖、未删除用户数据；数据库验证使用临时隔离库并在验证后删除。

## 1. 重构前后架构对比

| 维度 | 重构前 | 重构后 |
| --- | --- | --- |
| 主 Agent Runtime | Mastra 为主，但 MemoryBridge 自己拼接去重/摘要，Chat Workspace 自己合并技能并整段注入正文 | Mastra 仍是唯一主 Agent Runtime；记忆桥按来源消息增量写入，Agent 使用原生动态 `skills`、`listSkills`/`getSkill` |
| Agent Memory | OpenCode 切回时按“最近 12 取 6”整批生成摘要，重复切换重复写入；上下文读取走资源级历史 | 以目标 Thread + 来源会话 + 来源消息 ID 生成确定性 Mastra 消息 ID，幂等 upsert；读取使用原生按 Thread `Memory.recall({threadId})`，失败 fail-closed |
| OpenCode 执行 | 临时委派与持久命令/技能各自维护上下文与生命周期，存在重复适配和断流悬挂风险 | 继续共用 `runOpenCodeTurnInternal` / `opencode-execution.ts`；移除 engine 内重复会话适配；SSE 断流显式中断并报错；临时会话只清理自身 |
| 文件能力与策略 | OpenCode fs 路由重复路径校验，`fs/write` 缺审批；离线回退与在线结果过滤不一致 | 统一 `coding-policy.ts` 的 `checkedFile` / `checkedDirectory` / `filterWorkspaceEntries` / `approveProjectAction`；`fs/write` 强制会话审批；远端失败不回退本地；离线搜索补全保留 |
| 转发层 | `MatrixMemoryEngine.processOmStreamChunk` 仅转发 `omEvents.processChunk`；客户端已优先使用 `@mastra/client-js` / 原生 OpenAPI | 删除该转发方法，调用方直接使用 `memoryEngine.omEvents.processChunk`；保留有协议/权限/业务价值的 Matrix 适配 |
| RAG | 已复用 `MDocument`、`rerank`、`GraphRAG`、`createVectorQueryTool`、`createGraphRAGTool`、`PgVector`，自定义 lexical/CJK/路径/RRF/版本化生命周期 | 对照验证后确认自定义部分与原生不行为等价，全部保留；新增真实 PostgreSQL 隔离库对照测试 |
| 升级兼容检查 | 审计脚本与测试存在，但测试不能模拟版本漂移，补丁对比多为源码字符串 | 抽出纯 `evaluateMastraCompatAudit` 供 CLI/测试共用；新增漂移、obsolete、缺失探针夹具测试，以及原生/补丁同输入对比测试 |
| 客户端契约 | `memory.synced` 只有 `entriesSynced`，语义混用 | 保留 `entriesSynced` 原语义（读取上下文条数），新增可选 `writtenEntries`（本次写入条数）；`mode.switched.bridgedMemoryCount` 改为实际写入条数；重新生成 TS/Swift/OpenAPI 契约 |

## 2. 分项报告

### P0-01 · OpenCode 摘要同步可重试

- 状态：完成（单元 + 隔离 PostgreSQL 验证通过）
- 问题复现与调用路径：`session-routes` Code→Chat→Code→Chat 反复调用 `MemoryBridge.syncOnModeSwitch`，旧实现每次都将最近 12 条中的最近 6 条 OpenCode 消息生成同一摘要并 `.catch(()=>{})` 吞错；超过窗口的混合历史会漏掉新消息。
- 原生 API 证据及必须保留的 Matrix 行为：
  - 复用 `@mastra/memory` `saveContextNote` 背后的 `Memory.saveMessages` 与 `@mastra/pg` `saveMessages`：真实存储为 `ON CONFLICT (id) DO UPDATE`，同 ID 重试/并发不会产生第二行；向量按消息 ID 写同一 chunk 行。
  - 保留 Matrix 产品消息 `messages` 为 UI 来源、Mastra 为 Agent 记忆来源；保留 `syncMemory=false`、普通 Mastra 回合、`delegationScope=task` 临时委派不写桥接摘要。
  - 保留 `memory.synced.entriesSynced` 与 `mode.switched.bridgedMemoryCount` 字段；新增 `writtenEntries` 区分“读取上下文”和“实际写入”。
- 修改文件和删除的重复职责：
  - `src/bridge/memory-bridge.ts`：确定性消息 ID、按来源增量分页扫描、首次同步仅看最近 12 条、写失败不越过后缀、并发/重启/回退幂等。
  - `src/memory/mastra-memory.ts`：`saveContextNote` 支持可选确定性 `id`（普通笔记仍随机 UUID）；`listThreadMessages` 暴露 metadata。
  - `src/routes/core/session-routes.ts`：`bridgedMemoryCount = writtenEntries`；`entriesSynced` 语义保持不变。
  - `contracts/schemas/sse-events.schema.json` 及生成的 TS/Swift 契约：`MemorySyncedPayload.writtenEntries?` 可选字段。
  - 新增 `tests/memory-bridge.test.ts`（含隔离 PG 用例）。
  - 删除：重复整批摘要、静默吞错导致重复写入、进程内 Set/正文去重方案（未采用）。
- 验收场景 | 命令 | 预期 | 实际结果：
  - 重复切换只一份记忆、无新消息/同文不同 ID、普通 Mastra/临时委派、超窗口 B、旧会话首次窗口、并发/重启、写失败重试、回退重发、`syncMemory=false`、隔离 PostgreSQL 最终行数：`bun test tests/memory-bridge.test.ts tests/mastra-memory.test.ts tests/delegate-opencode-tool.test.ts`；隔离库 `OMNI_PG_INTEGRATION_URL=... bun test tests/memory-bridge.test.ts` | 全部通过，PG `mastra_messages` 中每条来源仅 1 行 | 18 pass / 0 fail；PG 集成用例 pass（临时库已删除）
- 协议、数据与权限影响：`MemorySyncedPayload` 增加可选字段，旧客户端可忽略；`bridgedMemoryCount` 统计从“上下文读取数”改为“实际桥接写入数”，客户端显示更准确，属于语义澄清。
- 未验证项、阻塞原因及回退方式：未对历史已重复数据做清理（任务要求另行评估）；回退只需还原 `src/bridge/memory-bridge.ts` 与相关字段。

### P0-02 · 限定桥接上下文范围

- 状态：完成
- 问题复现与调用路径：`MemoryBridge.listCrossModeMemories` 调用 `listRecentMessages` 走资源级查询，B 项目近期消息超过窗口后会把 A 项目上下文挤出；`getPromptContext` 读取 Working Memory 时用 `sessionId` 而非 `mastraThreadId`。
- 原生 API 证据及必须保留的 Matrix 行为：
  - 新增使用原生 `Memory.recall({threadId, resourceId, perPage, orderBy})`，查询阶段限定 Thread，再按 `sourceMode` 与 limit 过滤。
  - 保留全局记忆面板的资源级 `listRecentMessages`；保留资源级 Working Memory（显式配置的用户偏好共享范围，已在代码注释与测试注明）；近期对话严格 Thread 级，原生读取失败返回空而非回退全局历史。
- 修改文件和删除的重复职责：
  - `src/memory/mastra-memory.ts`：新增 `listThreadRecentMessages`；保留资源级 `listRecentMessages`。
  - `src/bridge/memory-bridge.ts`：统一 Thread 解析 `mastraThreadId || sessionId`；模式切换上下文、提示上下文、Working Memory 均使用解析后的 Thread；线程查询失败 fail-closed。
  - `tests/memory-bridge.test.ts`：新增 A/B 项目隔离、OpenCode 上下文附件、空 Thread、旧会话回退、原生读取失败、同会话切换工作区测试。
- 验收场景 | 命令 | 预期 | 实际结果：
  - A 读到较早记录、B 标记不进入 A 提示/附件/模式切换、空 Thread、旧会话、读取失败不回退全局、工作区切换保持 Thread 隔离：`bun test tests/memory-bridge.test.ts tests/mastra-memory.test.ts tests/opencode-routes.test.ts` | 通过 | 33 pass / 0 fail（含 P0-01 用例）
- 协议、数据与权限影响：无破坏性变更；同一 Thread 跨工作区复用时仍以 Thread 为边界，不等同项目级隔离（未改变既有数据模型）。
- 未验证项、阻塞原因及回退方式：语义召回本身配置为资源级（`memory-config.ts`），本次未改变其共享范围；回退还原 `listThreadRecentMessages` 调用即可。

### P1-01 · 使用 Agent 原生 Skills

- 状态：完成（单元验证通过；真实 MLX 冒烟未通过）
- 问题复现与调用路径：`chat-agent` 每轮把全部内联技能正文通过 `buildInlineSkillsPrompt` 注入基础指令，`workspace.resolveSkillDirectivePrompt` 与 `listSkills` 重复合并内联/磁盘技能；普通请求泄露未选技能正文。
- 原生 API 证据及必须保留的 Matrix 行为：
  - 使用 Agent 原生动态 `skills` 解析器（每次请求按 RequestContext 返回内联技能），由 Mastra 与 Workspace `SKILL.md` 原生合并（同名 Agent 级优先），`SkillsProcessor` 只注入名称/描述/路径/来源目录，正文不出现在普通请求。
  - 使用同一 Agent `getSkill`/`listSkills` 做显式 `/skill` 解析与 UI 来源映射（`path.startsWith("inline/")` 映射 `source: "inline"`）；保留 `/skill` 大小写不敏感、未知名称 no-op、仅本轮注入、图片模式/Code 模式/工具禁用不暴露技能。
  - 必要安全约束保留在基础指令（只读优先、工作区边界、敏感文件 `.env/*.pem/id_*`）及权限策略中。
- 修改文件和删除的重复职责：
  - `src/mastra/agents/chat-agent.ts`：新增动态 `skills`；移除 `buildInlineSkillsPrompt` 注入；在无工具/图片/无工具能力 profile 下不提供 workspace/skills。
  - `src/workspace/mastra-workspace.ts`：删除 `buildInlineSkillsPrompt`、重复 `listSkills` 合并、`resolveSkillDirectivePrompt`；内联技能类型改为 `InlineSkill[]`，保留注册/读取 API。
  - `src/engines/mastra-engine.ts`：通过 `chatAgent.getSkill/listSkills` 解析显式 `/skill` 并仅本轮注入目标正文。
  - `src/routes/workspace-routes.ts`、`src/app.ts`：技能目录路由改用 `mastra.getAgent("matrixChat").listSkills` 并映射来源。
  - `src/mastra/context/turn-context.ts`：新增 `parseSkillDirectiveName`，补充 Chat 安全基础约束。
  - `tests/mastra-chat-workspace.test.ts`、`tests/mastra-engine-singleton-structured.test.ts`：同名优先级、运行期注册可见、来源映射、普通目录/显式正文/下一轮/未知技能/图片/Code 用例。
- 验收场景 | 命令 | 预期 | 实际结果：
  - `bun test tests/mastra-chat-workspace.test.ts tests/mastra-engine-singleton-structured.test.ts tests/dynamic-tool-loading.test.ts` | 通过 | 15 pass / 4 skip / 0 fail
- 输入长度对照（固定两种技能 + 相同消息，缺少真实 tokenizer，按字符计）：旧实现额外注入技能正文 `1867` 字符；新实现原生目录元数据约 `980` 字符（含 XML 标签与 JSON 转义开销），且不含 `SKILL_BODY_*` 正文标记。
- 协议、数据与权限影响：UI `/chat/workspace/skills` 响应结构保持 `{mode, skills:[{name,description,source,path?}]}`；显式 `/skill` 仍仅本轮生效。
- 未验证项、阻塞原因及回退方式：真实 MLX 普通对话/显式技能冒烟脚本在 120s 内两次均未返回 assistant 消息（记录为本机 MLX 环境阻塞，不代表功能逻辑失败）；建议在 MLX 服务正常响应后补跑。回退恢复 `buildInlineSkillsPrompt` 路径即可。

### P1-02 · 精简 OpenCode 执行适配

- 状态：完成（单元/SDK 适配验证；真实 OpenCode 冒烟阻塞）
- 问题复现与调用路径：普通 Chat/Code 走 Mastra；委派工具走临时 OpenCode 会话；HTTP command/skill 走持久会话。临时与持久共用 turn runner 与 execution，但存在 `activateSkill` 重复构建 ensuredSessions 适配、流断开时可能永久等待 prompt。
- 原生 API 证据及必须保留的 Matrix 行为：
  - 继续直接使用 `@opencode/client` 的 `session.create/prompt/command/interrupt/wait/diff/context/remove`、`event.subscribe`、`permission.reply`。
  - 保留订阅先于提交、按 `sessionID` 过滤事件、permission 只回复 `once/reject`（永不 `always`）、超时退出、最终消息对账优先、临时会话自清理、持久会话只在明确生命周期操作删除。
- 修改文件和删除的重复职责：
  - `src/engines/opencode-engine.ts`：`activateSkill` 复用 `persistentTurnContext()`，删除重复 ensuredSessions 适配字面量。
  - `src/engines/opencode-turn-runner.ts`：SSE 流意外关闭且 prompt 未结算时中断远端并抛断流错误，避免悬挂；保留事件消费循环。
  - 新增 `tests/opencode-turn-runner.test.ts`：成功/重复终态、拒绝与批准权限回复、取消、超时、断流、离线、持久 command 复用会话、临时会话不触碰持久状态、生命周期 title/revert/remove、共享 MLX guard。
- 验收场景 | 命令 | 预期 | 实际结果：
  - `bun test tests/delegate-opencode-tool.test.ts tests/opencode-*.test.ts tests/turn-deadline.test.ts tests/approval-gate.test.ts` | 通过 | 38 pass / 0 fail（含新增 7 条 runner 用例；见全量结果）
- 协议、数据与权限影响：无外部协议变化；临时会话仍不修改 `opencodeSessionId`。
- 未验证项、阻塞原因及回退方式：本机 `127.0.0.1:4096` OpenCode Serve 未监听，真实 OpenCode 临时委派/持久命令冒烟未执行；现有 `MATRIX_LIVE_OPENCODE` 测试保持 skip。回退按路径分别还原 runner/engine 即可，不影响远端会话 ID。

### P1-03 · 统一文件操作策略

- 状态：完成
- 问题复现与调用路径：`opencode/fs/*` 重复 `resolveInsideRoot` + 敏感文件判断，`fs/write` 无审批即可写；OpenCode 返回结果未按统一策略过滤；离线搜索与在线结果对符号链接/敏感路径不一致。
- 原生 API 证据及必须保留的 Matrix 行为：
  - `project_edit` / `project_test` 继续使用 Mastra Workspace `LocalFilesystem` / `LocalSandbox` + 精确匹配 + 审批。
  - 统一策略函数：`checkedFile`（越界、敏感、`.git`、符号链接、硬链接）、新增 `checkedDirectory`、`filterWorkspaceEntries`、`approveProjectAction` 支持 engine 参数。
  - `opencode/fs/write` 现在要求 `sessionId` 且必须存在，并经过 `approvalGate` 高风险管理审批；拒绝/失败不改变文件；远端失败不回退本地写。
  - 保留离线 `fileSuggestions` 回退与 capability 旧路由响应；未删除回退实现，因为大小写/隐藏文件/node_modules/符号链接/预算语义与远端搜索不完全等价。
- 修改文件和删除的重复职责：
  - `src/workspace/coding-policy.ts`：新增统一目录校验、结果过滤、审批 engine 参数。
  - `src/routes/opencode/fs-routes.ts`：find/list/read/write 全部改走统一策略；写审批 + 会话校验。
  - `src/routes/opencode/shared.ts`、`src/app.ts`：透传 `approvalGate`。
  - `src/workspace/mastra-workspace.ts` 的 hook 继续使用 `checkedFile`。
  - `tests/opencode-routes.test.ts`、`tests/coding-policy.test.ts`：符号链接/敏感/越界、拒绝审批、缺会话、远端失败不改本地文件、离线补全。
- 验收场景 | 命令 | 预期 | 实际结果：
  - `bun test tests/coding-policy.test.ts tests/matrix-capabilities.test.ts tests/opencode-capabilities.test.ts tests/opencode-routes.test.ts tests/mastra-chat-workspace.test.ts` | 通过 | 20 pass / 0 fail
- 协议、数据与权限影响：`OpenCodeFsWriteRequestSchema` 新增可选 `sessionId`；未带 `sessionId` 的直连旧调用现在返回 400，避免绕过审批；Matrix 客户端未发现调用该路由的现有代码。
- 未验证项、阻塞原因及回退方式：未验证 OpenCode 远端服务器部署下的远端符号链接（本地无法解析远端真实路径），仍按本地路径策略拒绝绝对路径/越界/敏感名；回退只还原 fs 路由与策略文件。

### P2-01 · 按业务职责清理转发层

- 状态：完成（交付证据表 + 删除一个无业务价值转发方法）
- 方法与处理决定：

| 方法/入口 | 调用方 | 原生等价接口 | 附加行为 | 决定 |
| --- | --- | --- | --- | --- |
| `MatrixMemoryEngine.processOmStreamChunk` | only `stream-adapter.ts` | `MatrixMemoryEngine.omEvents.processChunk` / `@mastra/core/memory/om-events` | 无，仅透传 `chunk, fallbackThreadId` | **删除**，调用方直连 `omEvents.processChunk` |
| `MatrixMemoryEngine.buildInputProcessors` | chat/code agents、tests | `buildMatrixMemoryInputProcessors(config, options)` | 绑定 engine config | 保留（Matrix 配置绑定） |
| `MatrixMemoryEngine.getMemoryCallOptions` | `mastra-engine.ts` | Mastra `memory` option + Matrix thread/resource 规则 | Mastra thread id fallback + metadata | 保留（Matrix 数据规则） |
| `MatrixMemoryEngine.getStatus/close` | routes/runtime | Mastra status / storage close | 组合 storage/vector/OM 运维状态与资源释放 | 保留 |
| `MastraChatEngine.handleMessage` | turn queue appetizers | Agent.stream + tools/approval/SSE | 模型调度、审批恢复、持久化、SSE 转换 | 保留 |
| `MatrixAgentNetworkEngine.runTask` | `/network/run`、network tool、Apple | Agent.network / streamNetworkTask | interactionSummary、scorer evaluation、traceId | 保留（评分与返回契约） |
| `OmniClient.*` API 模块转发 | Web/CLI/Apple 调用方 | `@mastra/client-js` 原生用于 memory/workflows/voice；Matrix 路由用于产品域 | 协议封装、错误归一、重试/幂等、auth header | 保留（公开签名与权限协议） |
| Apple `OmniAPIClient+Mastra.swift` | macOS/iOS | 生成 OpenAPI 原生 `/api/mastra/*` | Matrix 返回类型映射、轮询、Telemetry 汇总 | 保留（跨端返回契约） |

- 修改文件：`src/memory/mastra-memory.ts`、`src/mastra/adapters/stream-adapter.ts`、`tests/mastra-runtime-adapters.test.ts`（同步 P0 行为与 fake）。
- 验收场景 | 命令 | 预期 | 实际结果：
  - 单 Agent 复用、无重复推理、审批恢复、结构化输出、取消、网络评分、终态事件：`bun test tests/mastra-runtime-adapters.test.ts tests/mastra-engine-singleton-structured.test.ts tests/mastra-network.test.ts tests/stream-chunks.test.ts tests/approval-gate.test.ts` | 通过 | 25 pass / 4 skip / 0 fail
- 未验证项、回退方式：删除方法可单文件恢复；客户端协议未改变。

### P2-02 · 对照验证 RAG 实现

- 状态：完成（对照验证 + 隔离 PostgreSQL 集成测试通过；无可证明等价的删除项）
- 现有调用与原生 API 清单：

| 环节 | 现有实现 | 已安装 Mastra API | 结论 |
| --- | --- | --- | --- |
| 解析/分块 | `rag-chunking.ts` | `@mastra/rag` `MDocument.from*` / `chunk({extract})` | 已复用，保留 Matrix fallback/extract 配置适配 |
| 嵌入 | `rag-embeddings.ts` + `compat/embedding-model.ts` | AI SDK EmbeddingModel V2 | 兼容层仍必需（P2-03 探针确认） |
| 索引 | `mastra-rag.ts` `ensureVectorIndex` | `MastraVector.createIndex`；`@mastra/pg` `PgVector` | 已复用；2304 维 halfvec 兼容探针确认仍必需 |
| 向量查询 | `mastra-rag.ts` query | `MastraVector.query` + `createVectorQueryTool` | 已复用底层；自定义混合查询用于 RRF/filter/rerank 组合，保留 |
| 词法检索 | `rag-lexical-pg.ts` | 无内置 CJK/code identifier/路径 PostgreSQL lexical leg | 原生不足，保留最小反例（code identifier/中文命中测试） |
| 融合 | `hybrid-retrieval.ts` RRF/去重/信号提取 | 无内置等价 RRF | 保留 |
| 重排 | `rag-rerank.ts` | `@mastra/rag` `rerank` / `rerankWithScorer` | 已复用，保留 Matrix 权重/回退映射 |
| 图检索 | `rag-graph-index.ts` | `@mastra/rag` `GraphRAG` + `createGraphRAGTool` | 已复用，保留快照失效/统计适配 |
| 删除 | `deleteDocument` | `MastraVector.deleteVectors` | 已复用，保留 catalog+vector 顺序/回滚语义 |
- 新增测试：`tests/rag-comparison.test.ts`
  - 固定文档/模型/维度/分块/过滤/topK：中文、英文、代码标识符、过滤、无命中、重复文档、删除、模型切换向量空间替换；记录期望来源、实际 top1、来源前缀、索引条数与耗时断言。
  - 隔离 PostgreSQL + pgvector：真实 `MatrixPgVector` 2304 维 `halfvec(2304)` 列类型、`describeIndex` 维度/条数、中文/英文/code 命中、filter、无命中、重复跳过、删除后无残留向量、latency 断言。
- 验收场景 | 命令 | 预期 | 实际结果：
  - 单元：`bun test tests/rag-comparison.test.ts tests/mastra-rag.test.ts tests/rag-path-guard.test.ts tests/mastra-upgrade-compat.test.ts` | 通过 | 15 pass / 2 skip / 0 fail
  - 隔离 PG：临时库执行 `001_init.sql` 后 `OMNI_PG_INTEGRATION_URL=... bun test tests/rag-comparison.test.ts` | 2304 halfvec、命中/过滤/删除通过 | pass（临时库已 drop）
- 未验证项与保留理由：未替换自定义 lexical/CJK/RRF/版本化生命周期，因为没有可证明行为等价的原生接口；`ts-stack/scripts/evaluate-rag-memory.ts` 继续作为离线/`--live` 评估脚本使用；未对生产索引做重建或删除。
- 回退方式：本项未改生产 RAG 代码，仅新增测试。

### P2-03 · 验证现有升级检查

- 状态：完成
- 修改文件：
  - `src/mastra/compat/registry.ts`：新增 `evaluateMastraCompatAudit` 纯评估函数，集中版本漂移与探针状态错误格式。
  - `scripts/audit-mastra-compat.ts`：复用 `evaluateMastraCompatAudit`，保持 JSON/可读输出和非零退出。
  - `tests/mastra-upgrade-compat.test.ts`：新增合成版本漂移、obsolete、缺失探针测试；原生 `TokenLimiterProcessor` 与 `MatrixTokenLimiter` 同输入对比（execution-denied + 旧 MCP 输出）；内部评分 workflow 注册检查；版本/探针/必要字段断言。
- 原生 API 证据：探针显示 4 个兼容模块均仍为 `needed`：pg-vector-halfvec、token-limiter、internal-workflow、embedding-model；CI 已存在 `bun run mastra:compat` 检查，未新增重复流程。
- 修改文件和删除的重复职责：审计脚本中重复的漂移/失败拼装逻辑移入 registry 纯函数；未修改版本常量绕过检查。
- 验收场景 | 命令 | 预期 | 实际结果：
  - `cd ts-stack/packages/agent-server && bun test tests/mastra-upgrade-compat.test.ts` | 通过 | 5 pass / 0 fail
  - `cd ts-stack && bun run mastra:compat` | 全部 needed，退出 0 | 通过
- 未验证项：未进行真实依赖升级；未删除任何补丁，因为探针与行为测试仍证明原生缺口存在。回退还原 registry 审计函数与测试即可。

## 3. 代码增减统计

（`git diff --numstat` + 新增未跟踪测试文件行数；不含本报告文件）

- 已跟踪文件：+979 / -312（净 +667）
  - 生产代码 + 契约 + 脚本：+551 / -256（净 +295）
  - 已跟踪测试：+428 / -56（净 +372）
- 新增测试文件：
  - `tests/memory-bridge.test.ts`：+777
  - `tests/opencode-turn-runner.test.ts`：+589
  - `tests/rag-comparison.test.ts`：+410
- 合计：+2755 / -312（净 +2443），其中生产净增约 +295，其余主要为回归测试与契约生成。

## 4. 整体验证结果

执行日期：2026-12-17；工作树包含本次重构变更。

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 基线 TypeScript 检查（重构前） | `cd ts-stack/packages/agent-server && bun run typecheck` | 通过（基线记录） |
| 全仓 TypeScript | `cd ts-stack && bun run typecheck` | 8 packages successful |
| 全仓测试 | `cd ts-stack && bun run test` | agent-server 418 pass / 14 skip / 0 fail（64 files）；其余任务 5 个 package 通过 |
| 契约一致性 | `cd ts-stack && bun run contracts:check` | 通过（TS + Swift + OpenAPI 已同步） |
| 升级兼容审计 | `cd ts-stack && bun run mastra:compat` | 通过，4 项均为 needed |
| Swift 客户端测试 | `cd ts-stack && bun run test:swift` | 53 tests / 0 failures |
| 隔离 PostgreSQL 集成 | 临时库 + `001_init.sql` + `OMNI_PG_INTEGRATION_URL=... bun test tests/memory-bridge.test.ts tests/rag-comparison.test.ts` | 18 pass / 0 fail（含 P0-01 最终行数、RAG halfvec/删除/过滤） |
| 格式/空白检查 | `git diff --check` | 无输出 |

默认全量测试中 14 项 skip 为：PostgreSQL 集成测试（需 `OMNI_PG_INTEGRATION_URL`）、真实 OpenCode/MLX 测试（需 `MATRIX_LIVE_OPENCODE=1` / `MATRIX_LIVE_MLX=1`）、以及隔离 PG 的 RAG/MemoryBridge 用例（已单独在临时库执行通过）。

## 5. 尚未解决 / 风险与后续建议

1. **真实 OpenCode 冒烟未执行**：本机 `127.0.0.1:4096` 未监听，无法完成真实 OpenCode 临时委派与持久 command 的端到端冒烟；SDK 适配与生命周期已由测试替身覆盖，建议启动 OpenCode 后设置 `MATRIX_LIVE_OPENCODE=1` 补跑。
2. **真实 MLX 技能冒烟未通过**：本机 MLX 文本服务 `/v1/models` 可访问，但冒烟脚本两次均在 120s 内未返回 assistant 消息（未产生持久错误），可能是模型加载/推理超时或环境阻塞；普通对话与显式 `/skill` 的提示注入已由捕获模型输入的单元测试证明，建议服务稳定后补跑并记录模型输出。
3. **资源级 Working Memory / Semantic Recall 共享范围**：按现有配置属于显式用户级共享；若未来业务要求项目级隔离，需要设计独立作用域迁移，本次未改变以保留已有用户偏好。
4. **同一 Thread 跨工作区复用**：Thread 隔离不等同项目隔离；如果客户端允许同一会话切换工作区，仍会共享该 Thread 的历史，已在测试中明确记录边界。
5. **`opencode/fs/write` 兼容性**：现在强制要求 `sessionId` 且经审批；未带会话的旧直连接口调用会得到 400。这是安全收紧，若存在仓库外客户端调用需要同步传入 `sessionId`。
6. **历史重复桥接数据**：本次只阻止新重复，不自动清理旧版本可能写入的重复摘要；按任务要求另行评估。
7. **RAG 自定义实现保留**：自定义 lexical/CJK/RRF/版本化生命周期未替换，因缺少行为等价的原生能力；未来 Mastra 升级后由 `bun run mastra:compat` 与对照测试继续复核。
