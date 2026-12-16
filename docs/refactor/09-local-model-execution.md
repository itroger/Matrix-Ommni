# 第二阶段：本地模型执行优化

## 目标

将本地 Apple Silicon MLX 推理锁从「整个 Agent 轮次」收敛到「真实模型推理调用」，使用户审批与工具执行期间释放推理资源，并按六级优先级正确调度本地任务。

## 实现

### 1. MLX 调度收敛到实际推理阶段

- 新增 `createMlxGuardedLanguageModel()`（`ts-stack/packages/core-infra/src/llm/mlx-guarded-model.ts`），使用 Vercel AI SDK 原生 `wrapLanguageModel` 中间件包装本地 `mlx` / `mlx-vlm` 模型。
- 仅在 `doGenerate` 或流式 `doStream` 的真实 GPU 推理期间持有 `MLXSerialQueue` 锁；流式推理在流消费完成、取消或中止时释放锁。
- 模型权重加载/切换通过 `ModelRouter.setLocalModelLoader()` 注册的加载器在队列锁内、推理前执行，保证单模型 MLX 服务的切模与推理串行化。
- `MastraChatEngine` 与 `AgentNetwork` 不再用 `executeWithGuard` 包裹整个 `agent.stream()` / `network()` 调用；工作流与评估器也改为通过 `ResolvedModel.priority` 在每次模型推理调用上调度。

### 2. 用户审批期间释放推理资源

- 工具调用审批（`ApprovalGate.requireApproval`）发生在两次模型流式推理之间，不再占用 MLX 硬件锁。
- 审批等待期间其他本地推理请求（如另一会话的 `interactive-chat` / `interactive-code`）可立即进入队列执行；审批通过后的下一次模型调用再重新获取锁。

### 3. 工具执行期间允许其他推理请求进入

- 多步 Agent 循环中每个 step 的模型推理独立获取/释放锁，工具执行阶段不阻塞其他本地推理请求。
- OpenCode 外部轮次保留粗粒度锁（无法拦截其进程内部请求），但优先级已按模式映射为 `interactive-code` / `interactive-chat`，并支持取消信号传递到模型加载。

### 4. 正确使用六级模型优先级

| 优先级 | 调度权重 | 使用场景 |
|---|---|---|
| `interactive-chat` | 0（最高） | Chat 对话、Agent Network（默认） |
| `interactive-code` | 1 | Code 模式对话、OpenCode 编程委派 |
| `interactive-image` | 2 | 本地图像生成 |
| `interactive-embed` | 3 | RAG 查询向量化 |
| `background-memory` | 4 | 后台记忆整理/观察记忆、工作流、RAG 文档元数据抽取、后台嵌入 |
| `background-evals` | 5（最低） | 后台评估 Judge、评测任务 |

- `ModelRouter.resolve(tier, mode, overrideModelId?, { priority })` 默认按交互模式分配 `interactive-chat` / `interactive-code`，并支持显式覆盖六档优先级。
- 移除内部调用点的旧三档别名（`normal` / `low`）；队列默认优先级调整为 `interactive-chat`。
- `MLXSerialQueue` 的 `pendingByPriority`、`activePriority`、超时、取消与防饥饿老化统计保持一致。

### 5. 取消、超时、模型切换测试

新增/完善的测试：

- `ts-stack/packages/agent-server/tests/mlx-model-scheduling.test.ts`
  - 流式推理期间持锁、消费完成/中止时释放；
  - 工具/审批阶段释放锁，其他推理可进入；
  - 队列超时不触发 `prepare` 与推理；
  - 优先级映射与 `prepare` 锁内执行顺序。
- `ts-stack/packages/agent-server/tests/mlx-resource-queue.test.ts`
  - 运行中任务被 `AbortSignal` 取消后及时拒绝调用方，但硬件槽位等待底层任务真正结束才释放，避免 GPU 重叠；
  - 队列超时后释放队列并继续执行后续任务；
  - 并发切换不同模型按序串行；
  - 等待切模的调用方取消不影响其他调用方；
  - 切模失败后可继续切换到后续模型。

### 6. 推理性能基准

扩展 `ts-stack/scripts/benchmark-mlx.ts`：

- 保留原有 6 级混合任务顺序、优先级老化、队列开销与实时推理（TTFT、tok/s、嵌入吞吐）基准。
- 新增 `turnPhaseScheduling` 场景：模拟「推理 → 用户审批 → 工具执行 → 再次推理」，验证审批与工具期间第二个推理请求可进入队列。
- 运行命令：

```bash
cd ts-stack
bun run scripts/benchmark-mlx.ts --json
```

本机（Apple M4 Pro 24GB）离线基线结果：

- 1,000 次串行入队开销：约 `1.05ms`（`1.05µs/task`）；
- 六级混合任务完成顺序：`chat -> code -> image -> embed -> background-memory -> background-evals`；
- 审批期间第二个推理请求延迟：`5.72ms`（`approvalOverlappedInference=true`）；
- 工具执行期间第二个推理请求延迟：`5.74ms`（`toolOverlappedInference=true`）；
- 实时模型服务未启动时，`liveInference` 如实标注 `unmeasured`。

## 验证命令

```bash
cd ts-stack
bun run --cwd packages/core-infra typecheck
bun run --cwd packages/agent-server typecheck
bun test packages/agent-server/tests/mlx-resource-queue.test.ts \
  packages/agent-server/tests/mlx-model-scheduling.test.ts \
  packages/agent-server/tests/model-router.test.ts
bun test packages/agent-server/tests
bun run scripts/benchmark-mlx.ts --json
```

验证结果：类型检查通过；MLX 调度/模型/队列测试 33 pass；`agent-server` 全量测试 352 pass / 11 skip / 0 fail；Benchmark 通过。
