# Matrix-AI Architecture Rules

## Mastra First

Matrix-AI is a local-first AI Agent application built on Mastra.

1. 优先使用当前安装版本的 Mastra 原生能力。

2. 新增功能前检查 Mastra 官方 API、SDK 和源码类型定义。

3. Mastra 已经提供的功能，禁止重复实现同等能力。

4. 禁止创建仅转发 Mastra 方法的 Engine、Manager 或 Service。

5. 优先直接使用 Mastra Agent、Tools、Workflows、
   Memory、Storage、Vector、Processors、Scorers。

6. 优先使用 MastraServer 原生 HTTP API。

7. TypeScript 客户端优先使用 @mastra/client-js。

8. 自定义 API 仅用于 Matrix 特有业务能力。

9. 自定义适配层必须具备明确的业务价值。

10. Mastra 已管理的状态和数据，避免重复持久化。

11. 禁止另行构建独立的 Agent Runtime、Agent Loop、
    Workflow Engine 或通用 Memory Engine。

12. 本地 MLX、OpenCode、Apple 系统能力通过
    Mastra 提供的扩展机制接入。

13. 测试替身应放在测试目录，禁止在生产 `src/` 中保留内存向量库、Mock 模型等测试替身。

14. 数据所有权必须明确：Matrix 业务表（`sessions`、`messages`、`approval_requests`、`rag_documents`、`push_devices`）由 Matrix `core-infra` 管理；Agent Memory、Workflows、Scores、Datasets、Schedules、Observability 状态统一由 Mastra `@mastra/pg` 管理。

15. 新增自定义实现或适配层时，必须在代码注释或设计说明中明确写明 Mastra 原生能力无法满足的具体原因。

16. Mastra 升级后重新检查自定义兼容逻辑（如 `MatrixPgVector`、`MatrixTokenLimiter`），
    对已被原生能力覆盖的实现进行清理。

最终目标是让 Mastra 负责 Agent 基础设施，OpenCode 负责专业编码执行，Matrix 专注于产品业务、权限、本地模型和多端体验。