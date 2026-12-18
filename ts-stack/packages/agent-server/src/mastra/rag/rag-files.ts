import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { assertPathInsideRoots, isSensitiveFilePath } from "@matrix-agent/core-infra";
import type {
  IngestPathInput,
  IngestPathResult,
  IngestTextInput,
  IngestTextResult,
  RagDocType,
} from "./rag-types.ts";

const DEFAULT_ALLOWED_EXTENSIONS = new Set([
  ".md",
  ".mdx",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".swift",
  ".json",
  ".yaml",
  ".yml",
  ".sql",
  ".sh",
  ".html",
  ".htm",
  ".py",
  ".rs",
  ".go",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  ".build",
  ".swiftpm",
  ".turbo",
  "coverage",
  "__pycache__",
  ".venv",
]);

const MAX_FILE_BYTES = 512 * 1024; // 512 KB per file

/**
 * True when `filePath` — or the file a symlink ultimately points at — matches
 * the shared sensitive-file rules (`.env*`, `*.pem`, `*.key`, `id_*`,
 * `~/.aws/credentials`, `~/.config/opencode/opencode.json`, …). Such files
 * must never be chunked into embeddings, otherwise their contents would leak
 * back out through `/rag/query`.
 */
export function isSensitiveIngestTarget(filePath: string): boolean {
  if (isSensitiveFilePath(filePath)) return true;
  try {
    return isSensitiveFilePath(realpathSync(filePath));
  } catch {
    return false;
  }
}

export function inferDocType(filePath: string): RagDocType {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".md" || ext === ".mdx") return "markdown";
  if (ext === ".json") return "json";
  if (ext === ".html" || ext === ".htm") return "html";
  return "text";
}

function collectIngestFiles(absPath: string, recursive: boolean, maxFiles: number): string[] {
  const fileList: string[] = [];
  const stat = statSync(absPath);

  if (stat.isFile()) {
    // A directly-targeted file bypasses the directory filters below, so it
    // needs its own sensitive-file gate before anything is read.
    if (isSensitiveIngestTarget(absPath)) {
      throw new Error(`Refusing to ingest sensitive file: ${absPath}`);
    }
    fileList.push(absPath);
  } else if (stat.isDirectory()) {
    const walk = (dir: string) => {
      if (fileList.length >= maxFiles) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (fileList.length >= maxFiles) return;
        if (entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (recursive && !IGNORED_DIRS.has(entry.name)) {
            walk(full);
          }
        } else if (entry.isFile()) {
          const ext = extname(entry.name).toLowerCase();
          if (DEFAULT_ALLOWED_EXTENSIONS.has(ext)) {
            fileList.push(full);
          }
        }
      }
    };
    walk(absPath);
  }

  return fileList;
}

function skipFile(
  files: IngestPathResult["files"],
  source: string,
  title: string,
  error: string,
): void {
  files.push({ source, title, status: "skipped", error });
}

/** Walks and ingests files under the allowed roots while enforcing size/security gates. */
export async function ingestRagPath(
  allowedRoots: string[],
  input: IngestPathInput,
  ingestText: (input: IngestTextInput) => Promise<IngestTextResult>,
): Promise<IngestPathResult> {
  const absPath = resolve(input.targetPath);
  if (!existsSync(absPath)) {
    throw new Error(`Path does not exist: ${absPath}`);
  }
  assertPathInsideRoots(allowedRoots, absPath);

  const recursive = input.recursive ?? true;
  const maxFiles = Math.min(Math.max(input.maxFiles ?? 60, 1), 300);
  const fileList = collectIngestFiles(absPath, recursive, maxFiles);

  let indexedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let totalChunks = 0;
  const files: IngestPathResult["files"] = [];

  for (const filePath of fileList) {
    const title = basename(filePath);
    try {
      if (isSensitiveIngestTarget(filePath)) {
        skippedCount += 1;
        skipFile(files, filePath, title, "Sensitive file");
        continue;
      }
      assertPathInsideRoots(allowedRoots, filePath);
      const fstat = statSync(filePath);
      if (fstat.size === 0 || fstat.size > MAX_FILE_BYTES) {
        skippedCount += 1;
        skipFile(
          files,
          filePath,
          title,
          fstat.size === 0 ? "Empty file" : `File exceeds ${MAX_FILE_BYTES} bytes`,
        );
        continue;
      }

      const content = readFileSync(filePath, "utf8");
      if (content.includes("\u0000")) {
        skippedCount += 1;
        skipFile(files, filePath, title, "Binary content");
        continue;
      }

      const res = await ingestText({
        title,
        content,
        source: filePath,
        docType: inferDocType(filePath),
        chunkSize: input.chunkSize,
        overlap: input.overlap,
        extract: input.extract,
        force: input.force,
        metadata: {
          extension: extname(filePath).toLowerCase(),
          bytes: fstat.size,
        },
      });

      totalChunks += res.chunkCount;
      if (res.skipped) {
        skippedCount += 1;
        files.push({
          source: filePath,
          title,
          status: "skipped",
          chunkCount: res.chunkCount,
        });
      } else {
        indexedCount += 1;
        files.push({
          source: filePath,
          title,
          status: "indexed",
          chunkCount: res.chunkCount,
        });
      }
    } catch (err) {
      failedCount += 1;
      files.push({
        source: filePath,
        title,
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    targetPath: absPath,
    indexedCount,
    skippedCount,
    failedCount,
    totalChunks,
    files,
  };
}
