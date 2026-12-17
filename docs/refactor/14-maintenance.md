# 降低维护成本：拆分与长期清理机制

日期：2026-12-17  
范围：`ts-stack/packages/agent-server`、`.github/workflows/ci.yml`

## 1. 拆分 `SessionTurnQueue`

原 `src/turns/turn-queue.ts`（1401 行）按职责拆分为四个模块，公开 API 与外部导入路径保持不变：

| 模块 | 职责 |
| --- | --- |
| `src/turns/turn-queue.ts` | 对外门面类 `SessionTurnQueue`，保持全部公开方法与类型再导出 |
| `src/turns/turn-queue-types.ts` | 依赖接口、持久化状态、队列/停止内部类型、`SessionBusyError` |
| `src/turns/turn-queue-state.ts` | 内存队列状态、准入、事件排序、单轮执行、停止原语 |
| `src/turns/turn-queue-durable.ts` | 持久化入队、幂等去重、启动崩溃恢复 |
| `src/turns/turn-queue-stop.ts` | 无条件中止、定向取消、独占维护操作 |

验证：`turn-queue.test.ts` + `turn-queue-durable.test.ts` 共 45 个用例全部通过。

## 2. 收敛 OpenCode 执行与状态同步

- 新增 `src/engines/opencode-execution.ts`：
  - `OpenCodeProviderSync` 统一管理 local MLX / VLM / direct cloud provider 配置的一次性同步，删除引擎内三组布尔标志和重复方法。
  - `runOpenCodeWithModel` 统一持久化轮次与临时委派轮次的本地模型加载与硬件队列保护（`executeWithGuard`），避免两条路径行为分叉。
  - `resolveOpenCodeWorkspace` / `toOpenCodeModelSelection` 统一工作区和模型映射。
- `src/engines/opencode-session-lifecycle.ts` 成为远端会话状态变更的唯一实现位置（创建/复用、切换模型、标题同步、删除、revert）；`opencode-session-sync.ts` 仅保留 Matrix 转录裁剪的同步计划计算，并再导出远端变更函数兼容既有调用方。
- 现有 OpenCode 路由、无回退、委派和持久化会话测试全部通过。

## 3. 按业务拆分路由模块

- `src/routes/core-routes.ts` 收敛为聚合入口，业务拆分至 `src/routes/core/`：
  - `health-routes.ts`：健康检查、模型目录、OpenCode MCP 列表
  - `form-routes.ts`：OpenCode 表单
  - `session-routes.ts`：会话 CRUD 与 Chat/Code 模式切换
  - `message-routes.ts`：消息发送、条件中止、转录截断
  - `approval-routes.ts`：审批
  - `event-routes.ts`：SSE 事件流
  - `session-helpers.ts` / `route-deps.ts`：工作区安全边界与依赖类型
- `src/routes/opencode-routes.ts` 拆分至 `src/routes/opencode/`：`discovery-routes.ts`、`fs-routes.ts`、`action-routes.ts`、`shared.ts`。
- `src/routes/mastra-routes.ts` 拆分至 `src/routes/mastra/`：`rag-routes.ts`、`network-routes.ts`、`observability-routes.ts`。
- 新增 `src/routes/request-validation.ts` 统一 JSON body 读取与附件校验，消除 core/OpenCode 路由重复校验逻辑。
- 对外注册函数 `registerCoreRoutes` / `registerOpenCodeRoutes` / `registerMastraRoutes` 签名保持不变。

## 4. Mastra 升级兼容测试

- 新增 `src/mastra/compat/registry.ts`：
  - 记录已验证的 Mastra 版本基线（core 1.89.0 / pg 1.40.0 / memory 1.43.0 / rag 2.8.3 / hono 1.7.31）。
  - 记录每个兼容模块的保留原因、废弃条件，并提供无数据库/无网络的运行时探针 `probeMastraCompat()`。
- 新增 `tests/mastra-upgrade-compat.test.ts`：
  - 版本漂移即失败，强制升级后重新审计；
  - 探针发现原生已覆盖（`obsolete`）或兼容层失效（`broken`）即失败并给出清理提示。
- 当前 4 个兼容模块均被探针确认仍为 `needed`。

## 5. 定期清理兼容代码

- 新增 `scripts/audit-mastra-compat.ts` 与根脚本 `bun run mastra:compat`，输出 JSON/可读报告，失败时返回非零退出码。
- CI 的 `ts-stack` 任务在单元测试后执行 `bun run mastra:compat`，每次 Mastra 升级都会自动阻止遗忘清理。
- 升级流程：
  1. 升级依赖并安装。
  2. 运行 `bun run mastra:compat` 查看漂移与探针结果。
  3. 对标记为 `obsolete` 的模块删除兼容代码与测试引用；对 `broken` 的模块更新实现。
  4. 运行全部测试后，更新 `VERIFIED_MASTRA_VERSIONS` 与 `MASTRA_COMPAT_MODULES`。
  5. 运行 `bun run mastra:compat && bun run test` 验证。
