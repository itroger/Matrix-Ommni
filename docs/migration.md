# 数据库与客户端迁移

## 选择初始化路径

首次搭建默认本机数据库按[快速开始](../README.md)操作。`bootstrap-macos.sh` 直接向本机 `omni_agent` 执行 SQL，不读取项目 `DATABASE_URL` 来选择目标，也不登记 Drizzle 迁移记录。当前 [0000 基线](../ts-stack/packages/core-infra/drizzle/0000_matrix_business_baseline.sql) 允许在旧表上重复应用。后续增量升级使用迁移命令，避免重复执行整套初始化脚本。

已有环境先备份数据库和对应代码版本，在副本验证恢复。检查根目录 `.env` 和当前 Shell 的 `DATABASE_URL` 是否指向同一目标。下列命令从仓库根目录运行，通过 Bun 显式读取配置。执行第一段确认数据库、用户、地址和扩展版本。

```bash
(
  set -e
  export DATABASE_URL="$(bun --env-file=.env -e 'process.stdout.write(process.env.DATABASE_URL || "")')"
  psql "${DATABASE_URL:?请先配置 DATABASE_URL}" -X -v ON_ERROR_STOP=1 \
    -c 'SELECT current_database(), current_user, inet_server_addr(), inet_server_port();' \
    -c "SELECT extname, extversion FROM pg_extension WHERE extname IN ('vector', 'uuid-ossp');"
)
```

自建数据库需先创建目标库。只有缺少扩展时才需执行下面的初始化 SQL，执行账户需要相应权限。已安装的扩展不会因此升级。

```bash
(
  set -e
  export DATABASE_URL="$(bun --env-file=.env -e 'process.stdout.write(process.env.DATABASE_URL || "")')"
  psql "${DATABASE_URL:?请先配置 DATABASE_URL}" -X -v ON_ERROR_STOP=1 -f infra/postgres/001_init.sql
)
```

安装依赖后，在根目录运行 `(cd ts-stack && bun run db:migrate)`。Drizzle 使用迁移记录管理 Matrix 业务表和索引。Mastra 表由 `@mastra/pg` 管理。旧版独立索引 SQL 和回滚脚本已移除。验证历史会话分页、审批、排队恢复与检索后再切换环境。需要回滚时恢复匹配的代码与数据库备份。

## 向量与记忆

- 切换嵌入模型后，通过已鉴权的 `POST /api/mastra/matrix/rag/reindex` 重建向量。若神经端点不可用并返回 503，先恢复端点再重试。核对已知文档的召回结果，避免在不同模型之间混用向量。
- 神经嵌入使用 `matrix_rag_chunks`，显式哈希使用 `matrix_rag_chunks_local_hash`。重建只读取当前索引，不能把另一个索引中的数据复制过来。切换模式后核对 `ragChunksUpdated` 与目标库文档。若目标索引为空，需从原始资料重新入库并验证召回。
- 保留 Matrix 消息与 Mastra 线程的关联。迁移不会自动删除旧 OpenCode 摘要，清理前须确认来源和引用关系。

## 客户端升级

下列相对路径使用默认前缀 `/api/mastra/matrix`。请求和响应类型见[共享契约](../contracts/README.md)。

| 操作 | 兼容要求 |
|---|---|
| `POST /opencode/fs/write` | 正文或查询参数必须包含 `sessionId`，缺失返回 400。写入仍需工作区校验和审批。 |
| `POST /sessions/:id/messages` | 重试同一请求复用 `Idempotency-Key` 或 `clientRequestId`，请求头优先。 |
| `GET /sessions/:id` | 按 `beforeCreatedAt` 和 `beforeId` 翻页，用 `limit` 控制页大小。 |
| SSE 重连 | 保留真实事件 ID，读取 `X-Matrix-Server-Instance`。收到 `resyncRequired` 时重新获取会话，结合 `resyncReason` 排查原因。 |
| 图片资产 | 原图路径为 `/assets/:assetId`，缩略图和元数据分别追加 `/thumb`、`/meta`。旧消息仍需支持 Base64。确认所有客户端支持引用后再考虑设置 `MLX_IMAGE_RETURN_BASE64=0`，恢复内联可设为 `1`。 |
