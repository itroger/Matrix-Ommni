import { open } from "node:fs/promises";
import { extname } from "node:path";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { checkedFile } from "./coding-policy.ts";

const languages = new Map([
  [".ts", "TypeScript"],
  [".mts", "TypeScript"],
  [".cts", "TypeScript"],
  [".tsx", "Tsx"],
  [".js", "JavaScript"],
  [".jsx", "JavaScript"],
  [".mjs", "JavaScript"],
  [".cjs", "JavaScript"],
  [".swift", "swift"],
]);
/**
 * Hard scope cap for Matrix's lightweight single-file `project_structure` tool.
 * This is already the single native ast-grep AST implementation: Mastra 1.90.0
 * Workspace exposes no AST symbol/call query tool, and `@opencode/client` 2.6.3
 * exposes no public LSP/AST API. Kept strictly for fast read-only symbol/call
 * listing without OpenCode; repo-wide code exploration belongs in OpenCode
 * (`delegate_opencode`), and no custom parser/indexer should be added here.
 */
export const STRUCTURE_SCOPE_LIMITS = {
  supportedQueries: ["symbols", "calls"] as const,
  maxFileBytes: 512 * 1024,
  maxMatches: 80,
  maxFilterChars: 160,
} as const;

const maxBytes = STRUCTURE_SCOPE_LIMITS.maxFileBytes;
let swiftReady = false;

export async function analyzeStructure(
  root: string,
  path: string,
  query: "symbols" | "calls",
  filter: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const language = languages.get(extname(path).toLowerCase());
  if (!language) throw new Error("Supported languages: TypeScript, JavaScript, TSX, JSX, Swift");
  const file = await open(checkedFile(root, path), "r");
  const source = await (async () => {
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > maxBytes)
        throw new Error("Expected a source file up to 512 KiB");
      return await file.readFile({ encoding: "utf8", signal });
    } finally {
      await file.close();
    }
  })();
  const { parse, registerDynamicLanguage } = await import("@ast-grep/napi");
  const swift = language === "swift";
  if (swift && !swiftReady) {
    const grammar = await import("@ast-grep/lang-swift");
    if (!swiftReady) {
      registerDynamicLanguage({ swift: grammar.default });
      swiftReady = true;
    }
  }
  signal.throwIfAborted();
  const kinds =
    query === "calls"
      ? ["call_expression"]
      : swift
        ? [
            "class_declaration",
            "function_declaration",
            "protocol_declaration",
            "property_declaration",
          ]
        : [
            "class_declaration",
            "function_declaration",
            "method_definition",
            "variable_declarator",
            ...(language === "JavaScript"
              ? []
              : ["interface_declaration", "type_alias_declaration", "enum_declaration"]),
          ];
  const nodes = parse(language, source)
    .root()
    .findAll({ rule: { any: kinds.map((kind) => ({ kind })) } });
  const matches = [];
  const needle = filter.toLowerCase();
  for (const node of nodes) {
    const name = (
      query === "calls" ? (node.field("function") ?? node.children()[0]) : node.field("name")
    )?.text();
    if (!name || !name.toLowerCase().includes(needle)) continue;
    if (matches.length === STRUCTURE_SCOPE_LIMITS.maxMatches)
      return { path, language, matches, truncated: true };
    const range = node.range();
    matches.push({
      kind: node.kind(),
      name: name.slice(0, 160),
      line: range.start.line + 1,
      endLine: range.end.line + 1,
    });
  }
  return { path, language, matches, truncated: false };
}

export function structureTool(root: string, signal: AbortSignal) {
  return createTool({
    id: "project_structure",
    description:
      "Read-only ast-grep: list declarations or calls with 1-based lines in one JS/TS/JSX/TSX/Swift file. Optional literal name filter.",
    inputSchema: z.object({
      path: z.string().min(1),
      query: z.enum(STRUCTURE_SCOPE_LIMITS.supportedQueries).default("symbols"),
      filter: z.string().max(STRUCTURE_SCOPE_LIMITS.maxFilterChars).default(""),
    }),
    execute: ({ path, query, filter }) => analyzeStructure(root, path, query, filter, signal),
  });
}
