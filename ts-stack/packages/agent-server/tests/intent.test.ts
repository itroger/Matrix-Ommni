import { expect, test } from "bun:test";
import { routeTurn } from "../src/turns/intent.ts";

test("a single conversation can alternate tasks without switching the session", () => {
  const modes = ["聊聊旅行", "分析当前项目架构", "今天的天气", "运行测试并修复错误", "技术方案讨论"]
    .map(content => routeTurn({ platform: "web", content }).mode);
  expect(modes).toEqual(["chat", "code", "chat", "code", "chat"]);
});

test("per-turn overrides preserve user input and OpenCode authorization", () => {
  const input = { platform: "cli" as const, content: "@chat 解释 main.ts" };
  expect(routeTurn(input)).toEqual({ mode: "chat", input: { ...input, content: "解释 main.ts" } });
  expect(input.content).toBe("@chat 解释 main.ts");
  expect(routeTurn({ ...input, content: "/code 继续" }).mode).toBe("code");
  const work = { ...input, content: "@opencode 按计划继续" };
  expect(routeTurn(work)).toEqual({ mode: "code", input: work });
});
