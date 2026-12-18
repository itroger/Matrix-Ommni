严格遵守项目 AGENTS.md 和 Mastra First 架构原则。

最终目标：
- Mastra 负责 Agent 基础设施。
- OpenCode 负责专业编码执行。
- Matrix 负责产品业务、权限、本地模型和多端体验。

执行要求：
1. 先检查现有源码、依赖版本、官方 API 和类型定义。
2. 优先使用 Mastra 和 OpenCode 原生能力，禁止重复造轮子。
3. 禁止新增仅转发 SDK 方法的 Engine、Manager、Service。
4. 保留必要的产品业务逻辑，删除已被原生能力覆盖的实现。
5. 保持现有功能、API 契约和数据兼容性。
6. 不修改当前任务范围之外的代码。
7. 直接完成代码修改，补充回归测试，执行类型检查和相关测试。
8. 不允许通过跳过测试、降低类型安全或删除功能解决问题。
9. 完成后输出修改文件、删除的重复实现、测试结果和剩余问题。

## 开发与验证

- 按 [Mastra First 架构](docs/architecture/mastra-first.md) 判断职责。保留兼容层时说明上游缺口、回归用例和删除条件。
- 修改跨端协议时按 [contracts 说明](contracts/README.md) 更新来源，在 `ts-stack` 运行 `bun run contracts:generate` 和 `bun run contracts:check`。不要手改生成文件。
- 在 `ts-stack` 执行 `bun run typecheck` 和相关测试。升级 Mastra 时运行 `bun run mastra:compat`，调整模块边界时运行 `bun run arch:check`。完整验证见[依赖指南](docs/dependencies.md)。

## 文档维护

- 优先更新现有主题文档。README 负责安装、使用和导航，架构文档记录职责、产品约束与取舍。
- 普通重构使用 Git 记录历史，避免新增阶段报告、任务提示词和执行流水账。
- 依赖版本以清单、锁文件和实际安装结果为准。修改公共 API、环境变量或启动方式时同步更新文档。
- 使用仓库相对链接。删除文档前迁移数据兼容要求、回滚方法和未完成事项。复测通过后移除已解决问题。
