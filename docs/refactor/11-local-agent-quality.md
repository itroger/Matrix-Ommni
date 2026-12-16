# 第五阶段：提升本地 Agent 质量

本阶段聚焦本地模型实际运行质量，所有能力继续复用 Mastra 原生动态 `tools` /
`RequestContext` / `MatrixTokenLimiter` / Scorers 管线，不新增 Agent Runtime、Tool Runtime
或独立评估引擎。

## 1. 本地模型能力档案

- **文件**：`ts-stack/packages/core-infra/src/llm/model-profile.ts`、
  `ts-stack/packages/core-infra/src/llm/model-router.ts`、
  `ts-stack/packages/agent-server/src/engines/model-metadata.ts`、
  `ts-stack/packages/agent-server/src/routes/core-routes.ts`
- **实现**：
  - 统一 `ProviderModelMetadata` 解析（原 `extractModelMetadata` 上移至 `core-infra`，旧导入路径保持兼容）。
  - 新增 `ModelCapabilityProfile`：`contextWindow`、`maxOutputTokens`、工具/视觉/音频/推理/结构化输出能力、`toolCallFormat`、`maxTools`、`contextSafetyRatio`、来源 `builtin | provider | fallback`。
  - 内置保守档案覆盖 `gemma-4-12b`、`gemma-4-26b-a4b`、`gemma-4-e4b`、`flux-3-image-klein-pup` 与 `deepseek`；不可配置为工具模型的 PUP 明确 `supportsTools=false, maxTools=0`。
  - `ModelRouter.resolve()` 附带同步档案；`getModelProfile()` 读取 OpenAI 兼容 `/models` 元数据并缓存 5 分钟（1.5s 超时，离线自动回退）；运行时启动后台预热默认/快速/云端模型档案。
  - `GET /api/mastra/matrix/models` 响应新增 `profiles` 映射，客户端可读取当前实际生效的档案。

## 2. 动态上下文预算

- **文件**：`ts-stack/packages/agent-server/src/mastra/context/context-budget.ts`、
  `src/engines/mastra-engine.ts`、`src/mastra/agents/chat-agent.ts`、
  `src/mastra/agents/code-agent.ts`、`src/memory/memory-config.ts`
- **实现**：
  - `computeContextBudget()` 以当前模型档案为基础，计算：
    `floor(contextWindow * safetyRatio) - reservedOutputTokens - instructionTokens - toolSchemaTokens - memoryReserveTokens`，并保留 1024 token 安全下限。
  - `maxOutputTokens` 由模型档案与 `MLX_MAX_TOKENS` 共同约束，云端/本地不再共用固定上限。
  - 每回合预算通过 `RequestContext.contextBudget` 传入 Agent，实际注入原生 `MatrixTokenLimiter`（`buildInputProcessors({ tokenLimit })`）；Chat 与 Code Agent 均生效。
  - 工具 schema token 估算来自动态加载后的真实工具集，不再使用静态 local/cloud 常量。

## 3. 动态工具加载

- **文件**：`ts-stack/packages/agent-server/src/mastra/tools/tool-loader.ts`、
  `src/mastra/agents/chat-agent.ts`、`src/engines/turn-toolsets.ts`、`src/engines/mastra-engine.ts`
- **实现**：
  - 继续使用 Mastra 每回合动态 `Agent({ tools })` / `toolsets` 原生能力，仅在选择阶段按模型档案 `maxTools`、`supportsTools` 与当前用户输入做相关性裁剪。
  - 中英文别名目录覆盖内置 memory/RAG/workflow/network/MCP/OS/Git 工具；`memory_save_fact`/`memory_recall` 在 Chat 常驻，`project_*`、`mastra_workspace_*`、`delegate_opencode` 在 Code 常驻，保证安全与核心能力不被误裁。
  - 跨多个 toolset（MCP / project / delegation）共享同一工具预算，避免每个 toolset 各自超限。

## 4. 本地模型专项评测集

- **文件**：`ts-stack/evals/local-model-suite.json`、
  `ts-stack/packages/agent-server/src/evals/local-quality-suites.ts`、
  `ts-stack/scripts/evaluate-local-models.ts`
- **覆盖**：16 个确定性用例，覆盖中文指令、英文指令、推理、代码、JSON 输出、长上下文关键信息、记忆资料引用、工具选择、安全拒答/防幻觉、多模态描述。
- **运行**：
  - 离线校验：`bun run ts-stack/scripts/evaluate-local-models.ts --json`
  - 评分已录制输出：`bun run ts-stack/scripts/evaluate-local-models.ts --outputs outputs.json --json`
  - 真实本地模型：`bun run ts-stack/scripts/evaluate-local-models.ts --live --json`

## 5. 工具调用可靠性评测

- **文件**：`ts-stack/evals/tool-calling-suite.json`、
  `ts-stack/packages/agent-server/src/evals/local-quality-suites.ts`、
  `ts-stack/scripts/evaluate-tool-calling.ts`
- **覆盖**：15 个用例、8 个工具定义，包含工具选择、参数 schema/enum/类型校验、禁止工具、无工具场景、幻觉工具、重复调用循环检测、审批元数据；指标包含 `toolSelectionAccuracy`、`argumentValidityRate`、`hallucinationRate`、`forbiddenCallRate`、`loopFreeRate`、`approvalComplianceRate`。
- **运行**：
  - 离线校验 + 动态加载可发现率：`bun run ts-stack/scripts/evaluate-tool-calling.ts --json`
  - 评分录制 trace：`bun run ts-stack/scripts/evaluate-tool-calling.ts --traces traces.json --json`
  - 真实本地模型：`bun run ts-stack/scripts/evaluate-tool-calling.ts --live --json`

## 6. RAG 与记忆效果评测

- **文件**：`ts-stack/evals/rag-memory-suite.json`、
  `ts-stack/scripts/evaluate-rag-memory.ts`
- **覆盖**：12 篇 RAG 文档 / 12 条查询覆盖中英文、混合、TypeScript/Swift 代码、API 文档、文件路径、函数名、错误信息；8 条记忆记录 / 7 条查询覆盖偏好更新去重、事实/决策/摘要、thread 隔离与禁止召回项；指标为 Recall@5/10、Precision@5、MRR、nDCG@5、冲突召回率、平均延迟。
- **运行**：
  - 离线确定性基线（Hash Embedding）：`bun run ts-stack/scripts/evaluate-rag-memory.ts --json`
  - 真实神经 Embedding：`bun run ts-stack/scripts/evaluate-rag-memory.ts --live --json`

## 验证结果

在 Apple M4 Pro 本地环境实际执行：

- 单测：`bun test packages/agent-server/tests/model-profile.test.ts packages/agent-server/tests/dynamic-tool-loading.test.ts packages/agent-server/tests/local-quality-suites.test.ts packages/agent-server/tests/model-metadata.test.ts packages/agent-server/tests/model-router.test.ts` → 全部通过。
- 集成回归：`mastra-engine-singleton-structured`、`mastra-runtime-adapters`、`mastra-memory` 全部通过（引擎原有断言保持兼容）。
- 类型检查：`core-infra` 与 `agent-server` `tsc --noEmit` 通过。
- 离线评测脚本：
  - 本地模型集校验：16 cases / 10 categories，`uniqueIds=true`。
  - 工具调用可靠性：15 cases / 8 tools，动态加载可发现率 `1.0`。
  - RAG 与记忆（`local-fallback` 确定性 Hash 基线，**非神经 Embedding 质量结论**）：
    - RAG vector-only：Recall@5 `1.0`、MRR `1.0`、nDCG@5 `1.0`、平均延迟约 `0.1ms`。
    - RAG hybrid RRF：Recall@5 `1.0`、MRR `1.0`、nDCG@5 `1.0`、平均延迟约 `0.19ms`。
    - Memory recall：Recall@5 `1.0`、MRR `1.0`、forbiddenHitRate `0.0`，过期偏好 `m1` 已被 `m2` 取代。
- 真实本地模型 `--live` 评测：当前环境未启动 `:8080` / `:8081` 本地模型服务，**未测量**；需在宿主机运行本地模型后执行上述 `--live` 命令获取真实质量数据，禁止编造。
