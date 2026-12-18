# 依赖升级与验证

## 版本依据

| 范围 | 声明与解析结果 | 升级注意事项 |
|---|---|---|
| Bun 工作区 | [根清单](../ts-stack/package.json)、[服务端清单](../ts-stack/packages/agent-server/package.json)、[锁文件](../ts-stack/bun.lock) | 检查根级 `overrides` 对 Mastra Core 和 Zod 的约束，核对所有包实际解析的版本。 |
| Apple | 各工程的 `Package.swift` 和 `Package.resolved` | 分别验证 AgentCoreKit、MLXSwiftServer、macOS 与 iOS。 |
| Python 图片服务 | [pyproject.toml](../infra/pyproject.toml)、[uv.lock](../infra/uv.lock) | 在仓库根目录用 `uv sync --project infra --locked --extra imagegen` 复现环境，验证生成与编辑。 |
| PostgreSQL 与 pgvector | [安装脚本](../infra/scripts/bootstrap-macos.sh)、目标库 `pg_extension` | 安装包版本和数据库启用版本可能不同。先按[迁移指南](migration.md)查询，再在副本验证向量写入、召回与索引。 |

## 升级顺序

1. 分组更新依赖与锁文件。先核对安装包导出的 API、类型定义和调用点。Mastra 与 AI SDK 需检查流式工具结果、历史消息和模型适配。OpenCode 客户端与实际服务端需联测发现、事件、审批和取消。
2. 在 `ts-stack` 运行下列检查。兼容性探针发现版本漂移时，复现[兼容层](architecture/mastra-first.md)所针对的场景，确认上游行为后再更新探针或删除补丁。
3. 涉及前端时，联测 OpenTUI 键盘操作、Web 与 WebView 的 Streamdown 渲染。涉及 Apple 契约时，另运行 `bun run test:swift` 并检查双端构建。真实模型与 OpenCode 验证见[已知问题](known-issues.md)。

```bash
bun run contracts:check
bun run mastra:compat
bun run typecheck
bun run test
bun run test:pg
bun run arch:check
bun run build
```

`test:pg` 使用临时 PostgreSQL 实例，需要本机 PostgreSQL 工具和可用的 vector 扩展。不要将集成测试指向日常使用的数据库。
