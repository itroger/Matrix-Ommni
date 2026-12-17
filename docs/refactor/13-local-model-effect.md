# 第七阶段：提升本地模型效果

本阶段在既有 Mastra 原生管线上补齐并强化七项本地模型效果能力，不新增独立 Agent Runtime、
Tool Runtime 或评估引擎；所有自定义代码都限定为 Matrix 特有的能力档案、硬件调度、
混合检索和评估资源策略。

## 1. 模型能力感知

- **文件**：`ts-stack/packages/core-infra/src/llm/model-profile.ts`、
  `src/llm/model-router.ts`、`src/config.ts`、`ts-stack/packages/agent-server/src/runtime.ts`
- **实现**：
  - OpenAI 兼容 `/models` 元数据解析扩展至 `architecture.input_modalities`、
    `capabilities.{vision,audio,reasoning,structured_output,tool_call_format}`、
    `max_context_length` / `max_completion_tokens` 等字段，并新增
    `supportsTemperature` 档案字段。
  - 新增 `MODEL_PROFILE_OVERRIDES_JSON` 配置，支持按精确模型 ID、子串或 `*`
    覆盖上下文窗口、输出上限、工具数、多模态/推理/结构化能力与安全比例；
    优先级为 provider `/models` 元数据 > 环境覆盖 > 内置档案 > 保守回退。
  - 启动时后台预热全部 `MLX_MODELS`（含 VLM 通道）的能力档案；`/models` 响应继续输出
    实际生效的 `profiles`。

## 2. 动态工具选择

- **文件**：`ts-stack/packages/agent-server/src/mastra/tools/tool-loader.ts`、
  `src/mastra/agents/chat-agent.ts`、`src/engines/turn-toolsets.ts`、
  `src/engines/mastra-engine.ts`
- **实现**：
  - 查询分词新增中文 bigram/trigram，工具描述可被中文查询直接命中（不再只依赖手工别名）。
  - 新增 `maxToolSchemaTokens` 预算：在 `maxTools` 数量上限之外同时约束工具 JSON schema
    token 总量，超限时保留常驻核心工具并停止追加低相关性工具。
  - 工具查询合并显式 `task`、用户输入与编辑器当前文件路径；工具预算仍跨 toolsets 共享。

## 3. 本地上下文预算优化

- **文件**：`ts-stack/packages/agent-server/src/mastra/context/context-budget.ts`、
  `src/engines/turn-toolsets.ts`、`src/mastra/agents/chat-agent.ts`
- **实现**：
  - 新增 `toolSchemaTokenBudget(profile)`：按模型可用上下文窗口的 22% 推导工具 schema
    预算（下限 900 tokens），与模型档案的 `contextSafetyRatio` 联动。
  - Chat/Code 的动态工具加载与 `computeContextBudget()` 使用同一份模型档案，
    小窗口本地模型不会再被大量工具 schema 挤占历史/上下文空间。
  - 保留原有 `MatrixTokenLimiter` 注入路径与自适应输出预留。

## 4. 真正的双路混合检索

- **文件**：`ts-stack/packages/agent-server/src/rag/hybrid-retrieval.ts`、
  `src/rag/rag-lexical-pg.ts`（新增）、`src/rag/mastra-rag.ts`、`src/rag/rag-types.ts`、
  `src/runtime.ts`
- **实现**：
  - `MatrixRagEngine.query()` 现在并行发起两条独立检索路径：
    1. `@mastra/rag` / `@mastra/pg` 稠密向量检索；
    2. 独立 PostgreSQL 词法/代码/路径检索（读取同一 `@mastra/pg` 向量表
       `metadata->>'text'|'title'|'source'`，不新增表、不重复存储分块）。
  - 新增 `fuseDualPathRRF()`：两条路径各自排序后做 RRF 融合，词法路径命中的 chunk
    即使不在向量 HNSW 候选窗口内也会进入结果，并输出
    `hybrid.mode=dual-path-rrf`、`retrievedBy`、双路 rank 与 `lexicalScore`。
  - 词法查询对 `%`/`_`/`\` 做 LIKE 转义，元数据过滤 key 做白名单校验；
    PostgreSQL 不可用或查询失败时自动退回向量路径，不影响可用性。
  - 离线/测试环境未注入 `lexicalSearch` 时回退为独立全量扫描索引分块，保留双路语义。
  - 离线评测脚本新增 `rag.dualPathHybrid` 指标，与旧 `hybridRrfFusion` 并存对比。

## 5. GPU 调度优先级优化

- **文件**：`ts-stack/packages/core-infra/src/llm/mlx-queue.ts`、
  `src/llm/model-router.ts`、`src/config.ts`、`ts-stack/scripts/benchmark-mlx.ts`
- **实现**：
  - 保留六级优先级顺序、防饥饿老化、取消/超时和审批/工具阶段释放锁。
  - 新增 `backgroundEvalsMinIntervalMs`（配置 `MLX_BACKGROUND_EVAL_MIN_INTERVAL_MS`，
    默认 750ms）：最低优先级 `background-evals` 连续启动时自动让出热/内存余量；
    空闲时仍可执行，不造成永久饥饿。
  - 队列快照新增 `pendingByWorkload`、`throttledCount`、
    `backgroundEvalsMinIntervalMs`、`lastBackgroundEvalStartedAt` 观测字段。

## 6. 降低后台评估资源占用

- **文件**：`ts-stack/packages/agent-server/src/evals/mastra-evals.ts`、
  `src/evals/eval-types.ts`、`src/runtime.ts`、`src/config.ts`
- **实现**：
  - 新增本地 Judge 串行门控 + 最小间隔（`EVAL_LOCAL_JUDGE_MAX_CONCURRENCY=1`、
    `EVAL_LOCAL_JUDGE_MIN_INTERVAL_MS=250`），并发后台评估不会同时压入本地 GPU。
  - 新增 `EVAL_JUDGE_MAX_INPUT_CHARS=6000`：对送入 Judge 的输入/输出/上下文截断，
    降低长文档评估的本地推理占用。
  - 自动网络/聊天回合默认限制最多 4 个 LLM Judge 指标
    （`EVAL_BACKGROUND_MAX_LLM_METRICS=4`），其余指标记录为预算跳过；
    `EVAL_BACKGROUND_ENABLED=false` 可完全跳过后台自动 LLM Judge。
  - 新增 `getResourceStats()` 暴露本地 Judge 调用数、排队数、跳过数与截断数。

## 7. 本地模型性能与质量基准

- **文件**：`ts-stack/scripts/benchmark-local-models.ts`（新增）、
  `ts-stack/evals/local-model-benchmark-baseline.json`（新增）、
  `ts-stack/scripts/benchmark-mlx.ts`、`ts-stack/scripts/evaluate-rag-memory.ts`、
  `ts-stack/packages/agent-server/src/evals/local-quality-suites.ts`、
  `ts-stack/package.json`、`.github/workflows/ci.yml`
- **实现**：
  - 新增统一基准脚本，组合：队列调度/审批与工具阶段重叠微基准、可选 `--live`
    本地 MLX TTFT/tok/s/嵌入吞吐探针、本地模型/工具调用/RAG 双路检索离线质量指标。
  - 支持 `--outputs` / `--traces` 评分录制结果、`--baseline` 阈值回归检测、
    `--save-baseline` 保存基线快照；回归时返回非零退出码。
  - 新增版本化基线文件 `evals/local-model-benchmark-baseline.json`（离线阈值与已测基线）。
  - 本地模型评测汇总新增平均输入/输出 token 与输出吞吐（tok/s）指标。
  - CI 的离线质量校验步骤新增 `benchmark-local-models.ts --json`。

## 验证结果

在 Apple M4 Pro 本地环境执行：

- 新增专项单测：`bun test packages/agent-server/tests/local-model-effect.test.ts`
  → 6 pass / 0 fail（覆盖能力元数据与覆盖配置、CJK 工具选择与 schema 预算、双路 RRF、
  PostgreSQL 词法 SQL 安全与转义、后台评估节流快照、后台 Judge 跳过）。
- 回归：`model-profile`、`dynamic-tool-loading`、`hybrid-retrieval`、`mastra-rag`、
  `mlx-resource-queue`、`mlx-model-scheduling`、`mastra-evals`、`local-quality-suites`
  → 55 pass / 0 fail。
- 类型检查：`core-infra` 与 `agent-server` `tsc --noEmit` 通过。
- `bun run scripts/evaluate-rag-memory.ts --json`：RAG 双路 Recall@5 `1.0`、
  MRR `1.0`、nDCG@5 `1.0`、forbiddenHitRate `0.0`。
- `bun run scripts/benchmark-local-models.ts --json`：基线比较 `PASS`。
- `bun run scripts/benchmark-local-models.ts --live --json`：本机已启动本地模型服务时实测
  `gemma-4-12B-it-8bit` 单轮 TTFT 约 `20.9s`、约 `14.4 tok/s`，32 条嵌入批处理约 `9.98 texts/s`；
  基线比较 `PASS`。未启动服务时 live 指标会如实标注 `unmeasured`。
