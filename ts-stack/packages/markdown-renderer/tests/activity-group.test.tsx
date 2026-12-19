import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityGroup, ToolCallRow } from "../src/components.tsx";
import { friendlyToolLabel } from "../src/structured-parts.tsx";

test("reasoning is folded inside the activity group disclosure", () => {
  const reasoning = { kind: "reasoning", partId: "r", text: "hidden chain" } as const;
  const props = { active: false, elapsedSec: "1" };
  const html = renderToStaticMarkup(createElement(ActivityGroup, { ...props, parts: [reasoning] }));
  // Collapsed by default: the group header shows, the reasoning body does not.
  expect(html).toContain("已工作");
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("hidden chain");
  const mixed = renderToStaticMarkup(
    createElement(ActivityGroup, {
      ...props,
      parts: [
        reasoning,
        {
          kind: "tool",
          partId: "a",
          callId: "a",
          toolName: "read",
          args: {},
          status: "success",
          startedAt: new Date().toISOString(),
        },
      ],
    }),
  );
  // A single group disclosure folds both reasoning and tools together.
  expect(mixed.match(/aria-expanded="false"/g)).toHaveLength(1);
  expect(mixed).not.toContain("hidden chain");
});

test("tool calls render as compact trace rows with preview and persisted duration", () => {
  const html = renderToStaticMarkup(
    createElement(ToolCallRow, {
      tool: {
        callId: "call-1",
        toolName: "read",
        args: { path: "src/app.ts" },
        status: "success",
        startedAt: "2026-01-01T00:00:00.000Z",
        completedAt: "2026-01-01T00:00:01.500Z",
      },
      toolLabel: friendlyToolLabel,
    }),
  );
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("读取");
  expect(html).toContain("src/app.ts");
  expect(html).toContain("1.5s");
  expect(html).not.toContain("rounded-xl border border-border/70");
});
