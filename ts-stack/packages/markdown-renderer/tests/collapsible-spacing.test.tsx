import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityGroup, ReasoningBlock } from "../src/components.tsx";
import { QuestionCard, TodoCard } from "../src/structured-parts.tsx";

const caseOf = (name: string, html: string) => ({ name, html });

test("collapsible sections keep equal top and bottom margins", () => {
  const cases = [
    caseOf(
      "reasoning",
      renderToStaticMarkup(
        createElement(ReasoningBlock, {
          text: "thought",
          streaming: false,
          elapsedSec: "1.0s",
        }),
      ),
    ),
    caseOf(
      "activity",
      renderToStaticMarkup(
        createElement(ActivityGroup, {
          active: false,
          elapsedSec: "1",
          parts: [{ kind: "reasoning", partId: "r", text: "thought" }],
        }),
      ),
    ),
    caseOf(
      "todo",
      renderToStaticMarkup(
        createElement(TodoCard, {
          part: {
            args: {
              todos: [{ id: "1", content: "task", status: "pending" }],
            },
            result: undefined,
            status: "success",
          },
        }),
      ),
    ),
    caseOf(
      "question",
      renderToStaticMarkup(
        createElement(QuestionCard, {
          part: {
            args: {
              questions: [
                {
                  question: "Pick one",
                  options: [{ label: "A" }],
                },
              ],
            },
            result: undefined,
            status: "success",
          },
        }),
      ),
    ),
  ];

  for (const { name, html } of cases) {
    expect(html, name).toContain('class="my-3');
    expect(html, name).not.toContain("mb-3");
  }
});
