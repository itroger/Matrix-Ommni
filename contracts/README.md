# Cross-Language Contracts (`contracts/`)

本目录是四端（CLI / Web / macOS / iPhone）与双核后端（Hono + Mastra + OpenCode V2）的**唯一契约真源**（Single Source of Truth）。

## 生成流程

```
contracts/schemas/*.json          ←—— 唯一真源（JSON Schema draft 2020-12）
        │
contracts/codegen/generate.ts     ←—— bun 运行，零依赖，双输出
        ├─→ ts-stack/packages/shared-types/src/generated/contracts.ts   (Zod，保留运行时校验)
        └─→ apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/GeneratedContracts.swift
             (Codable & Sendable & Equatable，嵌套类型 / memberwise init 自动生成)
```

```bash
# 重新生成两端产物
bun contracts/codegen/generate.ts

# CI 漂移检测：schema 变了但产物没重新生成就 fail
bun contracts/codegen/generate.ts --check
```

**修改线缆类型时只改 schema，然后重新生成。** 不要手改 `generated/contracts.ts` 或 `GeneratedContracts.swift`（文件头有 DO NOT EDIT 标记）。

## Schema 清单

- `schemas/interaction.schema.json`：`InteractionMode`、`ClientPlatform`、`ModelTier`、`Session`、`Message` 及全部 REST 请求体（`CreateSessionRequest`、`SendMessageRequest`、`UpdateSessionRequest`、`TruncateSessionRequest`、`FormReplyRequest` 等）
- `schemas/approval.schema.json`：高危工具挂起审批协议（`ApprovalRequest`、`ApprovalDecision`、`ApprovalDecisionRequest`、`ApprovalRiskLevel`）
- `schemas/sse-events.schema.json`：全局 SSE 事件总线统一信封、15 种事件载荷（`TranscriptPart`、`CodeDiffPayload`、`FormRequest`、`TokenUsage` 等）与 `OmniSSEEvent` 判别联合
- `schemas/mastra.schema.json`：Mastra 原生能力路由（memory / workflows / RAG / agent network / evals / telemetry）的请求体与响应体
- `schemas/server.schema.json`：agent-server 状态类 REST 响应（`WorkspaceListResponse`、`OmniHealthStatus`、`ActiveStreamSnapshot`）
- `schemas/push.schema.json`：iOS APNs 设备令牌与 Live Activity 推送注册契约（`PushDeviceTokenRequest`、`PushDeviceTokenResponse`）

## 支持的 JSON Schema 子集与自定义关键字

生成器支持：`$defs`、跨文件 `$ref`（`<file>.schema.json#/$defs/<Name>`）、`type`（含 `["T", "null"]` 可空联合）、字符串 `enum` / `const`、`properties` / `required` / `additionalProperties`、`items` / `minItems` / `maxItems`、`minimum` / `maximum`、`minLength` / `maxLength`、`format: uuid | date-time`、`default`、`oneOf`（带 const 判别字段）。

自定义关键字：

| 关键字 | 作用 |
| --- | --- |
| `x-any` | 任意 JSON 值（TS: `z.unknown()`，Swift: `JSONValue`） |
| `x-ts-trim` | TS 侧在长度校验前 `.trim()` |
| `x-swift-flat` | 判别联合在 Swift 侧合并为一个宽容结构体（`TranscriptPart` 用） |
| `x-swift-nested-in` / `x-swift-nested-name` | 在 Swift 容器类型内嵌套声明并重命名（如 `OmniHealthStatus.Services`） |
| `x-swift-type` | 覆盖 Swift 属性类型（如 `FormField.default: FormAnswerValue?`） |
| `x-swift-ignore` | Swift 侧跳过该 def（TS 照常生成） |

## 手写层（codegen 之外的例外，均有注释说明）

- **TS** `packages/shared-types/src/`：
  - `interaction.ts` / `approval.ts`：纯 re-export 门面，保持历史导入路径不变。
  - `sse.ts`：重建 `OmniSSEEventSchema`，仅替换 `message.completed.usage` 的 token 清洗 transform（transform 不是校验，JSON Schema 表达不了）。
  - `mastra.ts`：保留跨字段 refine（workflow 输入必须为对象；RAG ingest 必须 path/content 二选一；`overlap < chunkSize`）及自由 record 的 `RunWorkflowRequest` / `ResumeWorkflowRequest`。
  - `model-display.ts`、`transcript-groups.ts`、`local-auth.ts`、`local-access.ts`：纯客户端逻辑，无线缆类型。
- **Swift** `AgentCoreKit/Sources/AgentCoreKit/Contracts.swift`：
  - 历史类型别名（`OmniSession = Session` 等）、宽容解码助手（`JSONValue`、`FormAnswerValue`）、`ModelDisplayName`、`TranscriptGrouping`、`QuestionAnswers`、`OmniSSEEvent` 枚举（带 legacy 事件名兼容）、`ConnectionState`、计算型 `Identifiable` 扩展。

## CI 守卫

在 CI 中执行 `bun contracts/codegen/generate.ts --check`（或 `ts-stack` 里的 `bun run contracts:check`）：`contracts/schemas/*.json` 变更而产物未重新生成时直接 fail，杜绝三份手写漂移（历史上 `ModelTier.auto`、Swift `ApprovalRequest.payload` 缺失等漂移就是这么产生的）。
