import { parseInlineMarkdown } from "@matrix-agent/markdown-renderer/inline";
import { expect, test } from "bun:test";

test("form labels preserve arithmetic, globs and escaped emphasis", () => {
  for (const text of ["2 * 3 * 4", "*.ts", "foo_bar_baz", "<dev>"]) {
    expect(
      parseInlineMarkdown(text)
        .map((part) => part.text)
        .join(""),
    ).toBe(text);
  }
  expect(parseInlineMarkdown("\\*literal\\*")).toEqual([{ text: "*literal*", code: false }]);
});

test("form labels retain nested styles and code", () => {
  expect(parseInlineMarkdown("***推荐***")).toMatchObject([
    { text: "推荐", italic: true, bold: true },
  ]);
  expect(parseInlineMarkdown("`*.ts`")).toMatchObject([{ text: "*.ts", code: true }]);
});
