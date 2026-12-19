import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QuestionCard } from "../src/structured-parts.tsx";

const questionArgs = {
  questions: [
    {
      header: "范围",
      question: "选择要处理的平台",
      multiple: false,
      options: [
        { label: "Web", description: "桌面 Web 工作台" },
        { label: "iOS", description: "移动客户端" },
      ],
    },
  ],
};

test("question card uses a quiet neutral card and flat option rows", () => {
  const html = renderToStaticMarkup(
    createElement(QuestionCard, {
      part: {
        args: questionArgs,
        result: 'User has answered your questions: "选择要处理的平台"="Web".',
        status: "success",
      },
    }),
  );
  expect(html).toContain("提问与回答");
  expect(html).toContain("选择要处理的平台");
  expect(html).toContain("Web");
  expect(html).toContain("bg-surface-active/75");
  // Codex-style neutral card: no amber/terracotta option borders.
  expect(html).not.toContain("bg-amber");
  expect(html).not.toContain("border-amber");
  expect(html).not.toContain("border-terracotta/55");
});

test("running question card still shows the waiting status", () => {
  const html = renderToStaticMarkup(
    createElement(QuestionCard, {
      part: { args: questionArgs, result: undefined, status: "running" },
    }),
  );
  expect(html).toContain("等待你的回答");
  expect(html).toContain("待作答");
});
