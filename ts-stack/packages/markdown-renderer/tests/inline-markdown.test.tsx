import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { InlineMarkdown, MarkdownBlock, STREAMDOWN_PLUGINS } from "../src/streamdown.tsx";

describe("InlineMarkdown", () => {
  test("renders bold CJK option labels without literal asterisks", () => {
    const html = renderToStaticMarkup(
      createElement(InlineMarkdown, { text: "**“大自然与户外”**" }),
    );
    expect(html).toContain("“大自然与户外”");
    expect(html).toContain('data-streamdown="strong"');
    expect(html).not.toContain("**");
  });

  test("renders bold CJK text adjacent to Chinese punctuation", () => {
    const html = renderToStaticMarkup(
      createElement(InlineMarkdown, { text: "既然你倾向于**“大自然与户外”**，为了帮你缩小范围。" }),
    );
    expect(html).toContain('data-streamdown="strong"');
    expect(html).not.toContain("**");
  });

  test("MarkdownBlock renders CJK emphasis inside sentences", () => {
    const text = "既然你倾向于**“大自然与户外”**，为了帮你缩小范围。";
    expect(STREAMDOWN_PLUGINS?.cjk).toBeDefined();
    const html = renderToStaticMarkup(createElement(MarkdownBlock, { text }));
    expect(html).toContain('data-streamdown="strong"');
    expect(html).not.toContain("**");
    const direct = renderToStaticMarkup(
      createElement(Streamdown, { mode: "static", plugins: STREAMDOWN_PLUGINS }, text),
    );
    expect(direct).toContain('data-streamdown="strong"');
  });

  test("keeps paragraph content inline by default and block when requested", () => {
    const inline = renderToStaticMarkup(createElement(InlineMarkdown, { text: "选项一" }));
    expect(inline).toContain("inline-markdown");
    expect(inline).not.toContain("inline-markdown-block");
    expect(inline).toContain("<span>选项一</span>");

    const block = renderToStaticMarkup(
      createElement(InlineMarkdown, { text: "选项一", block: true }),
    );
    expect(block).toContain("inline-markdown-block");
  });

  test("renders links as inert text inside option buttons", () => {
    const html = renderToStaticMarkup(
      createElement(
        "button",
        null,
        createElement(InlineMarkdown, { text: "[**详情**](https://example.org)" }),
      ),
    );
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain("href");
    expect(html).toContain("详情</strong>");
  });

  test("keeps unsupported syntax visible without block elements or controls", () => {
    for (const text of ["1. abc", "# foo", "- item", "![x](url)", "~~~js\nfoo\n~~~"]) {
      const html = renderToStaticMarkup(createElement(InlineMarkdown, { text }));
      expect(html).toContain(text);
      expect(html).not.toMatch(/<(?!\/?span)/);
    }
    expect(renderToStaticMarkup(createElement(InlineMarkdown, { text: "<dev>" }))).toContain(
      "&lt;dev&gt;",
    );
  });

  test("sanitizes raw HTML from agent-authored labels", () => {
    const html = renderToStaticMarkup(
      createElement(InlineMarkdown, { text: '<img src="x" onerror="alert(1)"> **安全**' }),
    );
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html).not.toContain("<script");
    expect(html).toContain("安全");
  });
});
