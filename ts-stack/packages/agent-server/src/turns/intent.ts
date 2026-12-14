import type { InteractionMode, SendMessageRequest } from "@matrix-agent/shared-types";

const projectIntent = /(?:分析|查看|读取|检查|审查|搜索|解释|修改|修复|重构|实现|开发|创建|更新|删除|运行|执行|编译|构建|调试|优化|添加|新增|补充|写).{0,28}(?:项目|仓库|工作区|架构|文件|目录|代码|函数|接口|组件|页面|模块|登录|功能|测试|脚本|命令|报错|漏洞|依赖|[a-z0-9_-]+\.[a-z]{1,8})|(?:当前项目|这个函数|这段代码|单元测试|跨文件|代码审查)|\b(?:fix|refactor|debug|implement|build|compile|run tests?|inspect repo|review code|edit file|git (?:diff|status))\b|\b[\w-]+\.(?:tsx?|jsx?|swift|py|go|rs|java|css|html|sql|json|md)\b|(?:^|\s)@[^\s]+[/.][^\s]+/i;

export function routeTurn(input: SendMessageRequest): { mode: InteractionMode; input: SendMessageRequest } {
  const text = input.content.trim();
  const override = /^[@/](chat|code)\s+([\s\S]+)$/i.exec(text);
  if (override) return {
    mode: override[1]!.toLowerCase() === "code" ? "code" : "chat",
    input: { ...input, content: override[2]! },
  };
  const code = /^@opencode\s+/i.test(text) || projectIntent.test(text) ||
    Boolean(input.context?.activeFilePath && /这里|这行|这个|当前|选中|this file/i.test(text));
  return { mode: code ? "code" : "chat", input };
}
