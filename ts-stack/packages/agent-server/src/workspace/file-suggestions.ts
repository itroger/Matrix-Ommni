import { opendir } from "node:fs/promises";
import { join, relative } from "node:path";
import { isSensitiveFilePath, resolveInsideRoot } from "@matrix-agent/core-infra";
import type { OpenCodeFsEntry } from "@matrix-agent/shared-types";

export async function fileSuggestions(root: string, options: {
  path?: string;
  query?: string;
  limit?: number;
  type?: OpenCodeFsEntry["type"];
}): Promise<OpenCodeFsEntry[]> {
  const query = options.query?.toLowerCase();
  const folders = [options.path || "."];
  const entries: OpenCodeFsEntry[] = [];
  let budget = 5000;
  for (const folder of folders) {
    const directory = resolveInsideRoot(root, folder);
    if (relative(root, directory).split("/").some(part => part.startsWith("."))) continue;
    const handle = await opendir(directory).catch(() => null);
    if (!handle) continue;
    for await (const item of handle) {
      if (--budget < 0) return entries;
      if (item.name.startsWith(".") || item.name === "node_modules" || item.isSymbolicLink()) continue;
      const path = relative(root, join(directory, item.name));
      if (isSensitiveFilePath(path) || (!item.isDirectory() && !item.isFile())) continue;
      const type = item.isDirectory() ? "directory" : "file";
      if (query && item.isDirectory()) folders.push(path);
      if (options.type && options.type !== type) continue;
      if (query && !path.toLowerCase().includes(query)) continue;
      entries.push({ path, type });
      if (entries.length >= (options.limit ?? 100)) return entries;
    }
  }
  return entries;
}
