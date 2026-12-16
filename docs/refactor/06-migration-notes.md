# Matrix-AI 重构迁移说明（Migration Notes）

日期：2026-12-16  
覆盖阶段：Phase 0 – Phase 5

---

## 1. 环境变量变更

### 新增可选环境变量（全部向后兼容）

| 变量名 | 默认值 | 用途 |
|---|---|---|
| `MLX_IMAGE_RETURN_BASE64` | `1` | 控制 `mlx-imagegen` 是否在返回轻量资产引用（`assetId`/`url`/`thumbnailUrl`）的同时继续内联返回旧 Base64 PNG。待全端确认资产引用展示稳定后，推荐设为 `0` 以消除 SSE 与数据库中的大体积 Base64 传输。 |
| `MATRIX_PYTHON` | 未设置 | 可选指定本地 MLX 服务使用的 Python 解释器路径。未设置时，`infra/scripts/*.sh` 自动优先使用 `infra/.venv/bin/python`（`uv` 虚拟环境），不存在时平滑回退到系统 `python3`。 |

### 删除环境变量

- **无**。所有既有环境变量保持兼容，无需破坏性修改现有 `.env`。

---

## 2. 数据库迁移与回滚

### 新增迁移文件

- 迁移：`infra/postgres/002_phase3_perf_indexes.sql`
- 回滚：`infra/postgres/002_phase3_perf_indexes.down.sql`
- 同步 Schema：`ts-stack/packages/core-infra/src/db/schema.ts`

### 变更范围（严格遵守数据所有权边界）

仅在 Matrix 业务表（`messages`、`approval_requests`、`rag_documents`）上新增 5 个精准索引（全部 `IF NOT EXISTS`）：
1. `idx_messages_session_created_id` — 支持长会话游标分页（`ORDER BY created_at DESC, id DESC`）
2. `idx_messages_session_client_request_id` — 部分索引，加速 `clientRequestId` 请求幂等查询
3. `idx_messages_pending_turns` — 部分索引，加速服务启动时 `recoverPendingTurns()` 扫描未完成 `queued`/`running` 轮次
4. `idx_approval_requests_pending_expires` — 部分索引，加速待审批列表与超时清扫
5. `idx_rag_documents_active_source` — 部分索引，加速未归档 RAG 文档按来源查询

**绝不修改任何 Mastra `@mastra/pg` 内部表。**

### 执行与回滚命令

```bash
# 应用迁移
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f infra/postgres/002_phase3_perf_indexes.sql

# 回滚迁移
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f infra/postgres/002_phase3_perf_indexes.down.sql
```

---

## 3. Python 环境变化

- 新增 `infra/pyproject.toml`（声明 `requires-python = ">=3.11,<3.14"` 及按服务拆分的 extras：`lm`、`embeddings`、`imagegen`、`vlm`、`all`）。
- 保留原有 `requirements.txt` 与现有本地模型缓存（`~/.cache/huggingface`），零破坏性。
- 在已安装 `uv` 的 macOS 开发机上可执行以下命令生成锁文件并同步隔离环境：

```bash
uv lock --project infra
uv sync --project infra --extra all
```

---

## 4. 服务启动方式

- 启动与停止脚本保持不变：`bun run up` / `bun run down`（调用 `infra/scripts/start-all.sh` / `stop-all.sh`）。
- 本地默认启动（`MASTRA_DEPLOYER=none`）不再加载任何云端 Deployer（Cloudflare / Netlify / Vercel），仅在显式配置对应 `MASTRA_DEPLOYER` 时按需动态 `import()`。
- 本地 `mlx-embeddings`（`:8081`）与 `mlx-imagegen`（`:8082`）新增 `POST /unload` 接口，用于在空闲或显存紧张时主动释放模型权重与 MLX Metal 缓存。

---

## 5. API 与协议兼容性

- **向后兼容**：所有既有 `/api/mastra/*` 原生端点与 `/api/mastra/matrix/*` 业务端点保持兼容。
- **请求幂等（可选增强）**：`POST /api/mastra/matrix/sessions/:id/messages` 支持 `Idempotency-Key` HTTP 请求头或请求体 `clientRequestId`，旧客户端不传时自动兼容。
- **长会话分页（可选增强）**：`GET /api/mastra/matrix/sessions/:id` 支持可选游标参数 `beforeCreatedAt`、`beforeId`、`limit`，不传时保持原有行为。
- **SSE 重连与恢复（可选增强）**：响应头新增 `X-Matrix-Server-Instance`，重连事件支持 `resyncRequired` / `resyncReason` 提示客户端全量拉取会话状态。
- **图片资产引用（渐进切换）**：新增受控端点 `/api/mastra/matrix/assets/:assetId`、`/thumb`、`/meta`；`markdown-renderer` 优先渲染缩略图、点击加载原图，并完整兼容历史 Base64 消息。

---

## 6. 回滚方法

1. **代码回滚**：每个重构阶段均为独立可回归提交，可通过 `git revert <commit>` 按阶段安全回滚，切勿使用 `git reset --hard`。
2. **数据库索引回滚**：执行 `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f infra/postgres/002_phase3_perf_indexes.down.sql`。
3. **Python 环境回滚**：若 `infra/.venv` 出现异常，删除 `infra/.venv` 或设置 `MATRIX_PYTHON=/path/to/python3`，启动脚本会自动回退至原系统 Python。
4. **图片内联回滚**：保持或设置 `MLX_IMAGE_RETURN_BASE64=1` 即可恢复旧内联 Base64 响应。
