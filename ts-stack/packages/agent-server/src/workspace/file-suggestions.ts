import { stat } from "node:fs/promises";
import { relative, sep } from "node:path";
import { LocalFilesystem } from "@mastra/core/workspace";
import { isSensitiveFilePath } from "@matrix-agent/core-infra";
import type { OpenCodeFsEntry } from "@matrix-agent/shared-types";
import { checkedDirectory } from "./coding-policy.ts";

/**
 * Local file-name suggestions fallback when OpenCode is unavailable.
 *
 * Mastra `LocalFilesystem` provides the native, containment-safe directory
 * listing; Matrix retains only the bounded breadth-first matching because the
 * native recursive listing has no scan budget, skips no hidden/node_modules
 * trees, and does not implement filename substring search.
 */
export async function fileSuggestions(root: string, options: {
  path?: string;
  query?: string;
  limit?: number;
  type?: OpenCodeFsEntry["type"];
}): Promise<OpenCodeFsEntry[]> {
  const rootInfo = await stat(root).catch(() => null);
  if (!rootInfo?.isDirectory()) return [];

  const query = options.query?.toLowerCase();
  const folders = [options.path || "."];
  const entries: OpenCodeFsEntry[] = [];
  const limit = options.limit ?? 100;
  let budget = 5000;
  const filesystem = new LocalFilesystem({
    basePath: root,
    contained: true,
    readOnly: true,
  });

  for (const folder of folders) {
    const directory = checkedDirectory(root, folder);
    const relativeFolder = relative(root, directory).split(sep).join("/") || ".";
    const parts = relativeFolder === "." ? [] : relativeFolder.split("/").filter(Boolean);
    if (parts.some((part) => part.startsWith(".") || part === "node_modules")) continue;

    const items = await filesystem.readdir(relativeFolder).catch(() => null);
    if (!items) continue;
    for (const item of items) {
      if (--budget < 0) return entries;
      if (item.name.startsWith(".") || item.name === "node_modules" || item.isSymlink) continue;
      const path = relativeFolder === "." ? item.name : `${relativeFolder}/${item.name}`;
      if (isSensitiveFilePath(path)) continue;
      if (item.type !== "file" && item.type !== "directory") continue;
      if (query && item.type === "directory") folders.push(path);
      if (options.type && options.type !== item.type) continue;
      if (query && !path.toLowerCase().includes(query)) continue;
      entries.push({ path, type: item.type });
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}
