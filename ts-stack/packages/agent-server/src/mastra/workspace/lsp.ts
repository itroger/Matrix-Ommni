import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import { relative, sep } from "node:path";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { checkedFile } from "./coding-policy.ts";

/**
 * Hard scope cap for Matrix's lightweight built-in `project_lsp` tool.
 *
 * Evaluated native alternatives (Mastra 1.90.0 / OpenCode SDK 2.6.3):
 * - Mastra Workspace LSP (`lsp: true` + `mastra_workspace_lsp_inspect`)
 *   requires a static sandbox process manager, external `vscode-jsonrpc` and
 *   an installed language-server binary, and its client exposes hover,
 *   diagnostics, definition, type-definition and implementation but not
 *   references. It also cannot run with zero external language-server installs.
 * - `@opencode/client` 2.6.3 exposes no LSP query API; complete repo-wide code
 *   intelligence is delegated through `delegate_opencode` instead.
 *
 * Matrix therefore keeps this bounded in-process Worker TypeScript
 * LanguageService as the single offline JS/TS definition/reference fallback
 * over explicitly supplied snapshots. The Worker uses a fixed internal
 * request/response message, not an LSP protocol layer.
 *
 * Architectural boundary:
 * - Kept strictly for zero-OpenCode/zero-external-language-server JS/TS
 *   definition & reference lookups over explicitly supplied source files.
 * - Do NOT expand this module into project-wide semantic indexing, tsconfig /
 *   node_modules resolution, multi-language LSP management, rename/codeAction,
 *   or continuous diagnostics. Those heavy capabilities belong in OpenCode
 *   (`delegate_opencode`) or Mastra Workspace LSP when configured.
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

const source = z
  .string()
  .max(LSP_SCOPE_LIMITS.maxPathChars)
  .regex(LSP_SCOPE_LIMITS.supportedExtensionPattern);
const schema = z.object({
  path: source,
  related: z.array(source).max(LSP_SCOPE_LIMITS.maxRelatedFiles).optional(),
  query: z.enum(LSP_SCOPE_LIMITS.supportedQueries),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
});

interface SourceDocument {
  path: string;
  text: string;
}

async function snapshot(root: string, paths: string[], signal: AbortSignal) {
  const docs = new Map<string, SourceDocument>();
  let remaining = LSP_SCOPE_LIMITS.maxTotalBytes;
  for (const path of paths) {
    signal.throwIfAborted();
    const target = checkedFile(root, path);
    const normalized = relative(root, target).split(sep).join("/");
    if (docs.has(normalized)) continue;
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.size > Math.min(remaining, LSP_SCOPE_LIMITS.maxFileBytes))
      throw new Error("Invalid or oversized LSP source");
    const file = await open(target, "r");
    try {
      const actual = await file.stat();
      if (actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1)
        throw new Error("LSP source changed");
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead !== stat.size) throw new Error("LSP source changed");
      remaining -= bytesRead;
      docs.set(normalized, { path: normalized, text: bytes.toString("utf8", 0, bytesRead) });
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
    for (const doc of docs.values())
      hash
        .update(JSON.stringify(doc.path))
        .update(`${String(Buffer.byteLength(doc.text))}:`)
        .update(doc.text);
    const key = hash.digest("hex");
    const hit = cache.get(key);
    if (hit) return structuredClone(hit);
    const result = await request(docs, args, deadline);
    if (cache.size >= LSP_SCOPE_LIMITS.cacheCapacity) cache.delete(cache.keys().next().value!);
    cache.set(key, structuredClone(result));
    return result;
  };
}

async function request(
  docs: Map<string, SourceDocument>,
  args: z.output<typeof schema>,
  deadline: AbortSignal,
) {
  deadline.throwIfAborted();
  const worker = new Worker(new URL("./lsp-worker.ts", import.meta.url));
  try {
    const raw = await new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        deadline.removeEventListener("abort", onAbort);
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
        worker.removeEventListener("messageerror", onError);
      };
      const onAbort = () => {
        cleanup();
        reject(deadline.reason);
      };
      const onError = (event: Event) => {
        cleanup();
        reject(new Error((event as ErrorEvent).message || "LSP worker failed"));
      };
      const onMessage = (event: MessageEvent) => {
        const data = event.data as { ok?: unknown; matches?: unknown; error?: unknown };
        cleanup();
        if (data?.ok) {
          resolve(data.matches);
        } else {
          reject(new Error(typeof data?.error === "string" ? data.error : "LSP worker failed"));
        }
      };
      deadline.addEventListener("abort", onAbort, { once: true });
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      worker.addEventListener("messageerror", onError);
      try {
        worker.postMessage({
          files: [...docs.values()],
          path: args.path,
          line: args.line - 1,
          column: args.column - 1,
          query: args.query,
        });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
    const locations = (Array.isArray(raw) ? raw : []).filter(
      (item): item is { path: string; line: number; column: number } =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as { path?: unknown }).path === "string" &&
        typeof (item as { line?: unknown }).line === "number" &&
        typeof (item as { column?: unknown }).column === "number" &&
        docs.has((item as { path: string }).path),
    );
    return {
      truncated: locations.length > LSP_SCOPE_LIMITS.maxMatches,
      matches: locations.slice(0, LSP_SCOPE_LIMITS.maxMatches),
    };
  } finally {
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
