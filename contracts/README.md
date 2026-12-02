# Cross-Language Contracts (`contracts/`)

本目录是四端（CLI / Web / macOS / iPhone）与双核后端（Hono + Mastra + OpenCode V2）的单一契约真源（Single Source of Truth）。

## Schema 清单

- `schemas/interaction.schema.json`：`InteractionMode` (`chat` / `code`)、`ClientPlatform`、`ModelTier`、`Session`、`Message`
- `schemas/approval.schema.json`：高危工具挂起审批协议（`ApprovalRequest`、`ApprovalDecision`、`ApprovalRiskLevel`）
- `schemas/sse-events.schema.json`：全局 SSE 事件总线统一信封与事件类型枚举

## 代码映射约定

- **TypeScript (`ts-stack/packages/shared-types`)**：使用 Zod 严格镜像本目录 JSON Schema，并在运行时校验所有 REST 与 SSE 负载。
- **Swift 6 (`apple-stack/Packages/AgentCoreKit`)**：使用 `Codable & Sendable` 结构体严格对齐字段名（camelCase）与 ISO-8601 时间格式。
