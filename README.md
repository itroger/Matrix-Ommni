# Matrix Agent

个人全栈多端 AI Agent 系统，完整支持 **聊天模式（Chat Mode / Mastra）** 与 **编码模式（Code Mode / OpenCode V2）**，打通 **CLI、Web、macOS、iPhone** 四端。

## 架构总览

- **本地推理层**：Apple Silicon + `mlx-lm` (`mlx_lm.server` `:8080`, `launchd` 守护) + `core-infra` 串行队列锁防统一内存 OOM。
- **云端模型路由**：Vercel AI SDK (`@ai-sdk/openai-compatible` + `@ai-sdk/anthropic`) 统一路由本地 `mlx-lm` 与 Claude / DeepSeek。
- **同构双核后端 (`ts-stack/packages/agent-server`)**：Bun + Hono (`:3000`) + 全局 SSE 事件总线 + Mastra (Chat Mode) + OpenCode V2 (Code Mode) + 双向记忆桥接器 + 高危权限挂起审批网关。
- **共享基础设施 (`ts-stack/packages/core-infra`)**：PostgreSQL 16 + `pgvector`、MCP 注册中心（macOS AppleScript 日历/备忘录/提醒事项、Git 等）。
- **四端客户端**：
  - CLI (`ts-stack/apps/cli`)：OpenTUI (`@opentui/solid`) + `bun build --compile`
  - Web (`ts-stack/apps/web`)：Next.js (App Router) + Tailwind CSS v4 + shadcn/ui + Streamdown + Monaco DiffEditor
  - Apple 原生 (`apple-stack/`)：Swift 6 (Strict Concurrency) + SwiftUI + `AgentCoreKit`

## 仓库目录结构

```text
.
├── contracts/                      # 跨语言契约中心 (JSON Schema & TS/Swift 类型规范)
├── ts-stack/                       # Bun Workspaces Monorepo
│   ├── packages/
│   │   ├── shared-types/           # 四端共享的 InteractionMode、SSE 事件、ApprovalRequest 定义
│   │   ├── client-sdk/             # 统一流式 HTTP/SSE 客户端与断线重连状态机
│   │   ├── core-infra/             # 统一模型路由(含 mlx-lm 串行队列锁)、pgvector 记忆、MCP 注册中心
│   │   └── agent-server/           # Hono 网关 + Mastra + OpenCode V2 同构双核 + 双向记忆桥接器
│   └── apps/
│       ├── cli/                    # OpenTUI 终端应用
│       └── web/                    # Next.js 双模自适应工作台
├── apple-stack/                    # Xcode Workspace & SwiftPM
│   ├── Packages/AgentCoreKit/      # Swift 6 共享核心库
│   ├── macOS-App/                  # NSPanel 全局悬浮窗 & AXUIElement 上下文读取
│   └── iOS-App/                    # 语音输入、APNs 锁屏审批、ActivityKit 灵动岛
└── infra/                          # launchd .plist、PostgreSQL 初始化 SQL 与运维脚本
```

## 快速开始

1. 安装依赖环境（Bun、PostgreSQL 16 + pgvector、mlx-lm）：
   ```bash
   ./infra/scripts/bootstrap-macos.sh
   ```
2. 复制环境变量并配置：
   ```bash
   cp .env.example .env
   ```
3. 初始化数据库：
   ```bash
   psql "$DATABASE_URL" -f infra/postgres/001_init.sql
   ```
4. 安装 TypeScript Monorepo 依赖并启动双核后端：
   ```bash
   cd ts-stack && bun install && bun run dev:server
   ```
