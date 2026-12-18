import { opendir } from "node:fs/promises";
import { relative, sep } from "node:path";
import { isSensitiveFilePath } from "@matrix-agent/core-infra";
import type { OpenCodeFsEntry } from "@matrix-agent/shared-types";
import { checkedDirectory } from "./coding-policy.ts";

/**
 * Local file-name suggestions fallback when OpenCode is unavailable.
 *
 * Matrix retains this minimal Node.js `opendir` implementation instead of
 * Mastra `LocalFilesystem.readdir` because the native API returns the complete
 * directory listing (`Promise<FileEntry[]>`) before returning and stats every
 * file to compute sizes. With a 5,000-entry scan budget, that eagerly reads and
 * stats whole large directories even when only the first few entries are
 * needed, increasing memory use, latency, and disk I/O. Node's async directory
 * iterator stops reading as soon as the bounded breadth-first matching returns.
 */
export async function fileSuggestions(
  root: string,
  options: {
    path?: string;
    query?: string;
    limit?: number;
    type?: OpenCodeFsEntry["type"];
  },
): Promise<OpenCodeFsEntry[]> {
  const query = options.query?.toLowerCase();
  const folders = [options.path || "."];
  const entries: OpenCodeFsEntry[] = [];
  const limit = options.limit ?? 100;
  let budget = 5000;

  for (const folder of folders) {
    const directory = checkedDirectory(root, folder);
    const relativeFolder = relative(root, directory).split(sep).join("/") || ".";
    const parts = relativeFolder === "." ? [] : relativeFolder.split("/").filter(Boolean);
    if (parts.some((part) => part.startsWith(".") || part === "node_modules")) continue;

    const handle = await opendir(directory).catch(() => null);
    if (!handle) continue;
    for await (const item of handle) {
      if (--budget < 0) return entries;
      if (item.name.startsWith(".") || item.name === "node_modules" || item.isSymbolicLink())
        continue;
      const path = relativeFolder === "." ? item.name : `${relativeFolder}/${item.name}`;
      if (isSensitiveFilePath(path)) continue;
      if (!item.isFile() && !item.isDirectory()) continue;
      const type = item.isDirectory() ? "directory" : "file";
      if (query && item.isDirectory()) folders.push(path);
      if (options.type && options.type !== type) continue;
      if (query && !path.toLowerCase().includes(query)) continue;
      entries.push({ path, type });
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}
