# Matrix 本地 Agent 重构任务书

2026-12-17 · 状态为待执行。本文是执行计划，勾选项需要实际证据。先读根目录 AGENTS.md 和 [上轮维护记录](14-maintenance.md)，以当前代码为准。

## 可直接交给 AI 的指令

```text
阅读 AGENTS.md 和 docs/refactor/15-mastra-opencode-ai-plan.md。执行指定任务 ID，未指定时按表中顺序逐项实施。每次先检查工作树和现有实现，记录基线，补能暴露问题的测试，再做最小改动并运行验收。核对本机已安装 SDK、类型定义、官方文档及调用方。原生能力已满足时直接复用，已有实现满足目标时提交验证证据即可。保留用户改动、既有客户端协议和安全边界。不要顺带升级依赖、清理历史数据或操作真实用户库。每项结束按文末模板报告，区分已通过、未验证和阻塞。遇到阻塞时继续独立任务，禁止跳过失败测试宣称完成。
```

| 顺序 | ID | 交付结果 | 依赖 |
|---|---|---|---|
| 1 | P0-01 | OpenCode 来源消息重复同步不再产生新记忆 | 无 |
| 2 | P0-02 | 桥接的近期对话限定在当前 Thread | 与 01 共用夹具，串行修改 |
| 3 | P1-01 | 原生技能发现、合并和按需加载 | 无 |
| 4 | P1-02 | 临时委派和持久会话共享可复用逻辑 | P0 的同步边界 |
| 5 | P1-03 | 文件操作统一权限和能力归属 | 先确认 P1-02 的路由清单 |
| 6 | P2-01 | 消除缺少业务价值的转发层 | P1 接口稳定 |
| 7 | P2-02 | 用对照测试决定 RAG 可删除范围 | 可独立执行 |
| 8 | P2-03 | 验证已有兼容检查，补齐缺口 | 可独立执行，升级时重复 |

## 执行约定

以下源码和测试路径均相对 `ts-stack/packages/agent-server/`。每项单独保留可审查的差异。先从仓库根目录运行以下命令，记录原有失败。测试涉及数据库时先确认指向隔离测试库。

```sh
git status --short
cd ts-stack/packages/agent-server
bun run typecheck
```

任务中的“回归”列出已有测试文件，执行方式如 `bun test tests/mastra-memory.test.ts`。把新增用例加入对应套件或新建测试文件，显式运行新增文件。每项结束重跑类型检查和相关测试，检查 `git diff --check` 及新增文件。测试替身只放在 tests/。修改前核对实际安装版本，审查时为 core 1.89.0、pg 1.40.0、OpenCode client 2.5.1。

保留普通 Chat/Code → Mastra Agent.stream → Tools 的主链路，以及 MLX 模型调度、取消、审批、SSE 和多端会话能力。Matrix 管产品消息、会话、审批、文档和推送设备，Mastra 管 Agent Memory 和框架运行状态。新增适配代码需注明原生能力缺口。只有涉及持久化语义或接口变化时才设计迁移，先证明旧客户端和旧数据仍可用。

## P0-01 · 让 OpenCode 摘要同步可重试

**入口**　`src/bridge/memory-bridge.ts` 的 syncOnModeSwitch、`src/engines/opencode-session-sync.ts` 的 isNativeOpenCodeMessage、`src/memory/mastra-memory.ts` 的 saveContextNote、`src/routes/core/session-routes.ts`。

1. 新建 tests/memory-bridge.test.ts。固定一条原生 OpenCode 消息，启用 syncMemory，执行 Code → Chat → Code → Chat。先复现两次保存同一内容。再覆盖无新消息、同文本不同消息 ID 和普通 Mastra 委派。
2. 检查 listMessages 的顺序、分页、稳定 ID 和回退语义。现有最近 12 条再取 6 条是摘要窗口，不能当作同步进度。用超过窗口的混合历史验证新消息不会被挤掉。明确旧会话首次同步范围，避免自动回灌全部历史。
3. 优先复用 Mastra 消息 ID 与 metadata。以目标 Thread、来源会话、来源消息 ID 确定身份，按来源增量生成摘要。避免仅用正文、整批哈希或进程内 Set 去重。验证已安装存储对同 ID 重试、并发和向量索引的处理，再选写入方案。普通用户笔记保持现有 ID 行为。
4. 写入失败后允许重试，不提前推进进度。检查现有 catch 和 memory.synced 事件。区分“读取到的上下文条数”和“本次写入条数”，核对 Swift 的 bridgedMemoryCount 与 entriesSynced 约定，保留原字段和兼容语义。

**验收**　同一来源重复切换只产生一份持久记忆。新增 B 后不再摘要 A。并发重入、重启重试、写失败再试、回退后重发均有用例。syncMemory=false、普通 Mastra 回合和临时委派均不写桥接摘要。用隔离 PostgreSQL 验证最终记录，单元测试只证明调用行为。

**回归**　`bun test tests/memory-bridge.test.ts tests/mastra-memory.test.ts tests/delegate-opencode-tool.test.ts`。回退时只撤销本项写入逻辑，保留已写数据。历史重复清理另行评估。

## P0-02 · 限定桥接上下文范围

**入口**　`src/bridge/memory-bridge.ts` 的 getPromptContext、listCrossModeMemories，`src/engines/opencode-engine.ts` 的 buildContextPromptFiles，`src/memory/mastra-memory.ts` 与 `src/memory/memory-config.ts`。

1. 构造共享 resourceId 的 A、B 两个项目，令 A 的 mastraThreadId 与 session.id 不同。B 写入超过当前查询窗口的近期消息，用唯一标记检查 A 发给 OpenCode 的最终上下文。
2. 统一读写 Thread 的解析规则，优先使用会话的 mastraThreadId，旧会话缺失时使用 session.id。使用原生按 Thread 读取历史的接口，在查询阶段限定范围，随后筛选模式和条数。保留全局记忆面板使用的资源级查询。
3. 分别核查 Working Memory、语义召回和近期对话的作用域。保留明确配置的用户级偏好，记录共享范围。若资源级记忆混入项目正文，先从外部委派上下文排除无法确认归属的内容。查询失败时不退回全局历史。

**验收**　A 能读到自己的较早记录，A 的提示词、上下文附件、模式切换结果均无 B 的项目标记。覆盖空 Thread、旧会话、原生读取失败、同一会话切换工作区。若同一 Thread 跨工作区复用，单列其边界与测试结果，不把 Thread 隔离等同于项目隔离。

**回归**　`bun test tests/memory-bridge.test.ts tests/mastra-memory.test.ts tests/opencode-routes.test.ts`。发生范围异常时停止附加不可信的近期对话，保留正常任务执行与权限检查。

## P1-01 · 使用 Agent 原生 Skills

**入口**　`src/workspace/mastra-workspace.ts`、`src/mastra/agents/chat-agent.ts`、`src/engines/mastra-engine.ts`、`src/routes/workspace-routes.ts`。核对 core/dist/agent 下 types.d.ts 和 agent.d.ts 中 skills、listSkills、getSkill。

1. 列出默认技能、动态注册、磁盘技能和必须始终生效的约束。把必要约束保留在基础指令或权限策略中。测试同名优先级、来源字段和运行期注册可见性。
2. 用 Agent 的动态 skills 配置提供内联技能，Workspace 提供目录。用同一 Agent 的 listSkills/getSkill 做发现和解析，传递正确的 RequestContext。保留 UI 需要的来源映射和显式 /skill 语法，包括大小写、未知名称及仅本轮生效。
3. 用两个带不同正文标记的技能捕获模型实际输入。普通请求只提供发现所需信息，显式请求仅加载目标正文一次。验证工具禁用、本地模型不能自主选择工具、图片模式、Code 模式。必要时仅为显式指令保留最小注入逻辑。
4. 确认无调用方后移除重复合并和 buildInlineSkillsPrompt。用固定模型、相同消息与相同技能集对比改动前后输入 Token，缺少实际 tokenizer 时报告字符数并注明单位。

**验收**　普通请求中无未选技能正文，冲突只返回一个技能，显式选择可用，下一轮无额外强制激活，原有工作区和审批限制保持。用真实 MLX 做普通对话和显式技能各一次冒烟测试，记录模型及结果。

**回归**　`bun test tests/mastra-chat-workspace.test.ts tests/mastra-engine-singleton-structured.test.ts tests/dynamic-tool-loading.test.ts`。若本地模型无法按需加载，保留显式选择路径，分开报告自主加载能力。

## P1-02 · 精简 OpenCode 执行适配

**入口**　`src/engines/{delegate-opencode-tool,opencode-engine,opencode-execution,opencode-turn-runner,opencode-session-lifecycle,opencode-session-sync}.ts` 和 `src/routes/opencode/action-routes.ts`。

1. 画出每个调用方的创建、运行、事件、终止和清理路径。先检查已有共享函数 runOpenCodeTurnInternal 与 opencode-execution.ts。列出 Web、Apple、SDK、HTTP 的使用证据，避免重复抽取。
2. 给 SDK 调用加测试记录，区分以下行为。普通 Chat/Code 无需启动 OpenCode。Mastra 委派创建临时会话，结果经 Tool Result 返回。原生 Command、Skill、Resume 可复用持久会话，支持表单、标题、回退和删除。
3. 逐段对比两条路径的参数构建、订阅、取消、权限回复、消息对账和异常清理。仅合并行为相同的代码。优先直接调用 SDK。保留订阅先于提交、按会话过滤、超时退出和最终消息校准。事件消费循环不能当作独立 Agent Loop 删除。
4. 明确会话所有权。临时任务结束负责清理自身，持久会话只在明确生命周期操作下删除。无消费者的接口需同时核查外部契约，不能仅据仓库搜索删除公开路由。

**验收**　每个任务只提交一次，成功、拒绝、取消、超时、断流、重复事件和 OpenCode 离线均有测试。终态仅一次，无遗留订阅，取消不影响旁路会话。临时任务不改变持久会话历史。保留 MLX Provider、审批和敏感路径策略。用测试工作区对真实 OpenCode 分别跑一次临时委派和持久命令。

**回归**　`bun test tests/delegate-opencode-tool.test.ts tests/opencode-*.test.ts tests/turn-deadline.test.ts tests/approval-gate.test.ts`。按路径分别提交差异，异常时只回退受影响路径，不改变远端会话 ID。

## P1-03 · 统一文件操作策略

**入口**　`src/workspace/{coding-policy,coding-tools,file-suggestions,mastra-workspace}.ts`、`src/routes/{capability-routes,opencode/fs-routes}.ts`、`src/engines/opencode-capabilities.ts`。

1. 对 find/list/read/write、project_edit、project_test 列出入口、执行位置、根目录、权限、限额和响应结构。标记 OpenCode 在线、离线、远程服务器三种部署。
2. 普通文件能力先检查 Workspace 原生工具。把重复的 Matrix 校验收敛到已有 policy 函数。受控修改继续走审批和精确匹配，禁止同时开放无约束写入或 shell。远端路径不可默认映射到本地。
3. 对比 fileSuggestions 与原生搜索的大小写、隐藏文件、符号链接、目录过滤和条数上限。只有行为等价时才删回退实现。保留离线文件补全和旧路由响应。

**验收**　相同权限下各入口对越界、敏感文件、符号链接和拒绝审批的处理一致。离线仍可补全，拒绝写入后文件内容不变。远端失败不会静默写到本地。

**回归**　`bun test tests/coding-policy.test.ts tests/matrix-capabilities.test.ts tests/opencode-capabilities.test.ts tests/opencode-routes.test.ts tests/mastra-chat-workspace.test.ts`。按读、写分别回退，禁止通过放宽策略恢复功能。

## P2-01 · 按业务职责清理转发层

**入口**　`src/runtime.ts`、`src/app.ts`、`src/engines/mastra-engine.ts`、`src/network/mastra-network.ts`、`src/memory/mastra-memory.ts`。同时核查 ts-stack/packages/client-sdk/src 与 Apple 的 OmniAPIClient+Mastra.swift。

1. 按方法列出调用方、原生等价接口、附加行为和处理决定。先选一个仅改名或透传参数的内部方法，迁移调用方并删除无引用代码。找不到可删项时交付证据表即可。
2. 保留 MLX 权重调度、模型选择、请求上下文、审批恢复、产品消息持久化和 SSE 转换。Network 的评分、交互摘要与 Apple 返回值需单独验证，禁止把它直接替换为原始流。
3. HTTP 和 TypeScript 客户端优先复用 MastraServer、@mastra/client-js。仅在协议和权限等价时合并入口。避免为重命名进行大范围文件移动。

**验收**　同一轮复用注册 Agent，普通请求无重复推理，审批恢复、结构化输出、取消、网络评分和终态事件与基线一致。列出删掉的调用层和保留理由。

**回归**　`bun test tests/mastra-runtime-adapters.test.ts tests/mastra-engine-singleton-structured.test.ts tests/mastra-network.test.ts tests/stream-chunks.test.ts tests/approval-gate.test.ts`。按单个方法恢复旧调用方，保持公开签名。

## P2-02 · 对照验证 RAG 实现

**入口**　`src/rag/{mastra-rag,rag-ingestion,rag-chunking,hybrid-retrieval,rag-lexical-pg,rag-rerank,rag-graph-index}.ts`、`src/mastra/compat/pg-vector.ts`。从仓库根目录核对 ts-stack/evals/rag-memory-suite.json 和 ts-stack/scripts/evaluate-rag-memory.ts 的运行条件。

1. 按解析、分块、嵌入、索引、向量查询、词法检索、融合、重排、图检索和删除列出现有调用与已安装 Mastra API。区分已复用能力与自定义逻辑。
2. 在隔离库固定文档、模型、维度、分块参数、过滤条件和 topK。加入中文、英文、代码标识符、重复文档、无命中、模型切换和删除场景。记录预期命中文档、实际排名、引用来源、索引条数与耗时。
3. 一次只替换一个行为等价的环节。对照两组输出，保留本地模型向量空间隔离、路径保护、中文检索补充和 Matrix 文档生命周期。原生能力不足时记录最小反例，无需强行删代码。
4. 检查重复导入、部分写入失败、删除后再查询、重建索引及 2304 维 halfvec 路径。测试替身不能证明 PostgreSQL 索引行为。禁止对生产索引运行重建或删除。

**验收**　固定用例预期命中不丢失，来源及过滤正确，无跨向量空间混查或删除后残留。报告前后排名与耗时，解释差异。若无法证明相容，保留原实现并给出证据。

**回归**　`bun test tests/mastra-rag.test.ts tests/rag-path-guard.test.ts tests/mastra-upgrade-compat.test.ts`。回退候选查询或分块实现，保留旧索引，索引格式迁移另行设计。

## P2-03 · 验证现有升级检查

**入口**　`src/mastra/compat/registry.ts`、`tests/mastra-upgrade-compat.test.ts`、仓库根目录的 ts-stack/scripts/audit-mastra-compat.ts 和 .github/workflows/ci.yml。

1. 先执行现有检查，核对注册表、实际安装版本、已导出补丁、测试与 CI 覆盖。复用现有 mastra:compat 命令。
2. 遍历注册表的每项 reason 和 obsoleteWhen。对原生实现与补丁使用同一输入，区分原生仍失败、原生已覆盖、环境无法验证。重点覆盖 execution-denied、旧 MCP 输出、2304 维索引及内部评分工作流，并核对其余注册项。
3. 缺少行为测试时先补测试。原生通过全部相关场景后，才移除对应补丁、导出、调用点和注册项，保留原生回归用例。避免只修改版本常量让检查变绿。
4. 用测试夹具模拟版本漂移与补丁过期，确认错误信息指出依赖和待复核项。已有 CI 充分覆盖时无需再建流程。

**验收**　每个保留项都有具体缺口、版本、触发用例、删除条件和检查入口。依赖升级本身不在本任务范围内。

**回归**　在 agent-server 执行 `bun test tests/mastra-upgrade-compat.test.ts`，在 ts-stack 执行 `bun run mastra:compat`。若删除后出现回归，连同注册记录恢复该补丁。

## 整体验收与交接

从仓库根目录执行。涉及原生客户端时在具备 Swift 工具链的环境运行最后一项。检查测试环境配置，服务依赖不可用时记录未覆盖范围。

```sh
cd ts-stack
bun run typecheck
bun run test
bun run contracts:check
bun run mastra:compat
bun run test:swift
```

每项使用以下模板。没有真实依赖验证的项目标明“仅单元验证”，不推断端到端结果。

```text
任务 ID / 状态 / 基线版本
问题复现与调用路径
原生 API 证据及必须保留的 Matrix 行为
修改文件和删除的重复职责
验收场景 | 执行命令 | 预期 | 实际结果
协议、数据与权限影响
未验证项、阻塞原因及回退方式
下一项及依赖是否满足
```
