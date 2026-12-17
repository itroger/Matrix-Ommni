import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { relative } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createTool } from "@mastra/core/tools";
import * as lsp from "vscode-languageserver-protocol/browser";
import { z } from "zod";
import { checkedFile } from "./coding-policy.ts";

/**
 * Hard scope cap for Matrix's lightweight built-in `project_lsp` tool.
 *
 * Comparison with Mastra's native Workspace LSP (`@mastra/core/workspace`
 * `lsp: true` + `mastra_workspace_lsp_inspect`): Mastra spawns external
 * language-server processes through a sandbox process manager, requires the
 * optional `vscode-jsonrpc` peer plus installed server binaries, and is aimed
 * at workspace edit diagnostics/location inspection. Matrix's default local
 * Code path must work with zero external language-server installs, so this
 * module keeps a bounded in-process Worker TypeScript LanguageService for
 * definition/reference lookups over explicitly supplied snapshots.
 *
 * Architectural boundary:
 * - Kept strictly for zero-OpenCode JS/TS definition & reference lookups over
 *   explicitly supplied source files.
 * - Do NOT expand this module into project-wide semantic indexing, tsconfig /
 *   node_modules resolution, multi-language LSP management, rename/codeAction,
 *   or continuous diagnostics. Those heavy capabilities belong in Mastra
 *   Workspace LSP (when language servers are installed) or OpenCode
 *   (`delegate_opencode`).
 */
export const LSP_SCOPE_LIMITS = {
  supportedQueries: ["definition", "references"] as const,
  supportedExtensionPattern: /\.[cm]?[jt]sx?$/,
  maxPathChars: 1024,
  maxRelatedFiles: 31,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxMatches: 80,
  timeoutMs: 10_000,
  cacheCapacity: 16,
} as const;

const source = z.string().max(LSP_SCOPE_LIMITS.maxPathChars).regex(LSP_SCOPE_LIMITS.supportedExtensionPattern);
const schema = z.object({
  path: source,
  related: z.array(source).max(LSP_SCOPE_LIMITS.maxRelatedFiles).optional(),
  query: z.enum(LSP_SCOPE_LIMITS.supportedQueries),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});

async function snapshot(root: string, paths: string[], signal: AbortSignal) {
  const docs = new Map<string, lsp.TextDocumentItem>();
  let remaining = LSP_SCOPE_LIMITS.maxTotalBytes;
  for (const path of paths) {
    signal.throwIfAborted();
    const target = checkedFile(root, path);
    const uri = pathToFileURL("/" + relative(root, target)).href;
    if (docs.has(uri)) continue;
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.size > Math.min(remaining, LSP_SCOPE_LIMITS.maxFileBytes)) throw new Error("Invalid or oversized LSP source");
    const file = await open(target, "r");
    try {
      const actual = await file.stat();
      if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1) throw new Error("LSP source changed");
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) throw new Error("LSP source changed");
      remaining -= bytesRead;
      const languageId = (/\.([cm]?ts|tsx)$/.test(path) ? "typescript" : "javascript") + (path.endsWith("x") ? "react" : "");
      docs.set(uri, { uri, languageId, version: 1, text: bytes.toString("utf8", 0, bytesRead) });
    } finally {
      await file.close();
    }
  }
  return docs;
}

type Result = { truncated: boolean; matches: { path: string; line: number; column: number }[] };

export function createLookup(root: string, signal: AbortSignal) {
  const cache = new Map<string, Result>();
  return async (input: z.input<typeof schema>) => {
    const args = schema.parse(input);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(LSP_SCOPE_LIMITS.timeoutMs)]);
    const docs = await snapshot(root, [args.path, ...(args.related ?? [])], deadline);
    deadline.throwIfAborted();
    const hash = createHash("sha256").update(JSON.stringify(args));
    for (const doc of docs.values()) hash.update(JSON.stringify(doc.uri)).update(String(Buffer.byteLength(doc.text)) + ":").update(doc.text);
    const key = hash.digest("hex");
    const hit = cache.get(key);
    if (hit) return structuredClone(hit);
    const result = await request(docs, args, deadline);
    if (cache.size >= LSP_SCOPE_LIMITS.cacheCapacity) cache.delete(cache.keys().next().value!);
    cache.set(key, structuredClone(result));
    return result;
  };
}

async function request(docs: Map<string, lsp.TextDocumentItem>, args: z.output<typeof schema>, deadline: AbortSignal) {
  const worker = new Worker(new URL("./lsp-worker.ts", import.meta.url));
  const rpc = lsp.createProtocolConnection(new lsp.BrowserMessageReader(worker), new lsp.BrowserMessageWriter(worker));
  const abort = () => rpc.dispose();
  deadline.addEventListener("abort", abort, { once: true });
  worker.onerror = abort;
  try {
    rpc.listen();
    await rpc.sendRequest(lsp.InitializeRequest.type, { processId: null, rootUri: null, capabilities: {} });
    await rpc.sendNotification(lsp.InitializedNotification.type, {});
    for (const textDocument of docs.values()) {
      await rpc.sendNotification(lsp.DidOpenTextDocumentNotification.type, { textDocument });
    }
    const params = {
      textDocument: { uri: docs.keys().next().value! },
      position: { line: args.line - 1, character: args.column - 1 },
    };
    const result = args.query === "references"
      ? await rpc.sendRequest(lsp.ReferencesRequest.type, { ...params, context: { includeDeclaration: true } })
      : await rpc.sendRequest(lsp.DefinitionRequest.type, params);
    const locations = (Array.isArray(result) ? result : result ? [result] : [])
      .filter((item): item is lsp.Location => "uri" in item && docs.has(item.uri));
    return {
      truncated: locations.length > LSP_SCOPE_LIMITS.maxMatches,
      matches: locations.slice(0, LSP_SCOPE_LIMITS.maxMatches).map(({ uri, range }) => ({
        path: fileURLToPath(uri).slice(1), line: range.start.line + 1, column: range.start.character + 1,
      })),
    };
  } catch (error) {
    deadline.throwIfAborted();
    throw error;
  } finally {
    deadline.removeEventListener("abort", abort);
    rpc.dispose();
    worker.terminate();
  }
}

export function lspTool(root: string, signal: AbortSignal) {
  return createTool({
    id: "project_lsp",
    description:
      "Lightweight JS/TS-only definition or reference lookup (1-based lines, UTF-16 columns) over explicitly supplied files (up to 31 related, relative imports only, no tsconfig/dependencies). For repo-wide symbol indexing, cross-language LSP, or large renames, use delegate_opencode when available.",
    inputSchema: schema,
    execute: createLookup(root, signal),
  });
}
