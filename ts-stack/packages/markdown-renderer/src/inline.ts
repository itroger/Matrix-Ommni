import { fromMarkdown } from "mdast-util-from-markdown";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";

interface InlineSegment {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

const extensions = [cjkFriendlyExtension()];

/** Shared by React and OpenTUI. Labels must never create nested controls. */
export function parseInlineMarkdown(text: string): InlineSegment[] {
  const literal = [{ text }];
  const { children } = fromMarkdown(text, { extensions });
  const paragraph = children[0];
  if (children.length !== 1 || paragraph?.type !== "paragraph") return literal;

  const segments: InlineSegment[] = [];
  function append(
    node: Extract<(typeof children)[number], { type: "paragraph" }>["children"][number],
    style: Omit<InlineSegment, "text">,
  ): boolean {
    switch (node.type) {
      case "text":
      case "inlineCode":
        segments.push({ ...style, text: node.value, code: node.type === "inlineCode" });
        return true;
      case "strong":
      case "emphasis":
      case "link": {
        const next =
          node.type === "strong"
            ? { ...style, bold: true }
            : node.type === "emphasis"
              ? { ...style, italic: true }
              : style;
        return node.children.every((child) => append(child, next));
      }
      default:
        // Preserve unsupported syntax, including HTML-like technical labels.
        return false;
    }
  }
  return paragraph.children.every((child) => append(child, {})) && segments.length
    ? segments
    : literal;
}
