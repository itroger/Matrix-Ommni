import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ActivityGroup } from "../src/components.tsx";

test("reasoning stays visible and only tools expose a disclosure", () => {
  const reasoning = { kind: "reasoning", partId: "r", text: "visible" } as const;
  const props = { active: false, elapsedSec: "1" };
  const html = renderToStaticMarkup(createElement(ActivityGroup, { ...props, parts: [reasoning] }));
  expect(html).toContain("visible");
  expect(html).not.toContain("aria-expanded");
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
  expect(mixed).toContain('aria-expanded="false"');
  expect(mixed).toContain("visible");
});
