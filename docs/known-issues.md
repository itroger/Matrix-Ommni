# 已知问题与验证边界

## 待复测的真实环境

2026-12-17 的记录中，OpenCode 本机服务未监听，真实委派和持久命令未完成验证。MLX 模型列表可访问，但两次技能请求在 120 秒内没有收到助手消息。两项均需在目标环境重新确认。

在 `ts-stack/packages/agent-server` 下分别运行下列命令。MLX 需要文本服务就绪，OpenCode 需要注册本机服务并配置 `mlx-local`。

```bash
MATRIX_LIVE_MLX=1 bun test tests/mastra-engine-singleton-structured.test.ts -t live
MATRIX_LIVE_OPENCODE=1 bun test tests/mastra-engine-singleton-structured.test.ts -t live
```

MLX 用例覆盖 LSP 调用。另在同一模型下分别发送普通消息与显式 `/skill` 请求，检查技能内容是否生效并记录首条回复耗时。OpenCode 需核对临时任务结束后的清理、持久会话复用以及审批和取消。记录环境与结果后更新本节。

远程 OpenCode 部署还需单独验证符号链接指向工作区外的情况。本机路径检查无法确认远端真实路径。

## 已知行为与数据边界

- **记忆范围**。Working Memory 和 Semantic Recall 可按用户资源共享。同一 Thread 切换工作区仍保留历史。要求项目隔离时，需要同时设计资源标识、线程分配和已有记忆的迁移方式。
- **历史重复摘要**。记忆桥的去重只防止新增重复，既有摘要未批量清理。排查时先核对 OpenCode 来源标记和对应线程，避免误删用户消息。
- **检索兼容性**。升级 Mastra 时需对照验证中文、代码符号、路径检索和版本回滚，再决定是否移除自定义融合逻辑。详见[架构说明](architecture/mastra-first.md)。
- **旧客户端写入**。缺少会话标识的 OpenCode 写入请求会被拒绝，升级方法见[迁移说明](migration.md)。
