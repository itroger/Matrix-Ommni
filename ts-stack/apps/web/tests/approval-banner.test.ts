import { expect, test } from "bun:test";
import type { ApprovalRequest } from "@matrix-agent/shared-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ApprovalBanner } from "../src/components/workbench/ApprovalBanner.tsx";

function render(
  request: Pick<ApprovalRequest, "engine" | "summary" | "payload" | "toolName">,
  queueCount = 1,
) {
  return renderToStaticMarkup(
    createElement(ApprovalBanner, {
      request: {
        id: "approval",
        sessionId: "session",
        status: "pending",
        riskLevel: "critical",
        createdAt: new Date().toISOString(),
        decidedAt: null,
        decidedByPlatform: null,
        reason: null,
        expiresAt: null,
        ...request,
      },
      queueCount,
      onDecision: () => {},
    }),
  );
}

test("授权卡片展示完整调用参数、中文风险和授权范围", () => {
  const args = { command: `echo ${"x".repeat(200)} END` };
  const html = render(
    {
      engine: "mastra",
      toolName: "shell",
      summary: `Execute tool "shell" with args: ${JSON.stringify(args).slice(0, 180)}`,
      payload: { args, runId: "internal-id" },
    },
    3,
  );
  for (const label of [
    "极高风险",
    "第 1 项，共 3 项",
    "仅允许一次",
    "会话内允许",
    "拒绝",
    "执行命令",
    args.command,
  ]) {
    expect(html).toContain(label);
  }
  expect(html).not.toContain("Execute tool");
  expect(html).not.toContain("internal-id");
});

test("OpenCode 逐项展示资源，并保留自定义说明和文件路径", () => {
  const request = {
    engine: "opencode" as const,
    toolName: "read",
    payload: { resources: ["a", "b", "a"], filePath: "/tmp/<file>" },
    summary: "OpenCode permission: read (a, b, a)",
  };
  const html = render(request);
  expect(html).not.toContain("OpenCode permission");
  expect(html.match(/申请访问的资源/g)).toHaveLength(2);
  expect(html).toContain("/tmp/&lt;file&gt;");
  expect(render({ ...request, summary: "检查配置" })).toContain("检查配置");
});

test("日历审批显示目标和时间范围", () => {
  const html = render({
    engine: "mastra",
    toolName: "apple_calendar_create",
    summary: "",
    payload: {
      args: { title: "例会", start: "2026-12-20T09:00", end: "2026-12-20T10:00", location: "上海" },
    },
  });
  for (const text of ["Mac 默认日历", "标题", "例会", "开始时间", "结束时间", "地点", "上海"])
    expect(html).toContain(text);
});
test("单个时间点的审批说明默认时长", () => {
  const html = render({
    engine: "mastra",
    toolName: "apple.calendar.create",
    summary: "",
    payload: { args: { title: "下班", start: "2026-12-19T18:00" } },
  });
  expect(html).toContain("默认持续 30 分钟");
});
