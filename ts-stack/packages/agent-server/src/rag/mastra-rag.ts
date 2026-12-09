import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { MDocument } from "@mastra/rag";
import {
  assertPathInsideRoots,
  isSensitiveFilePath,
  type PgVectorStore,
  type RagDocument,
  type RagSearchResult,
  type RagStats,
} from "@matrix-agent/core-infra";

export type RagDocType = "markdown" | "text" | "json" | "html";

export interface IngestTextInput {
  title: string;
  content: string;
  source?: string;
  docType?: RagDocType;
  chunkSize?: number;
  overlap?: number;
  metadata?: Record<string, unknown>;
}

export interface IngestTextResult {
  document: RagDocument;
  skipped: boolean;
  chunkCount: number;
}

export interface IngestPathInput {
  targetPath: string;
  recursive?: boolean;
  maxFiles?: number;
  chunkSize?: number;
  overlap?: number;
}

export interface IngestPathResult {
  targetPath: string;
  indexedCount: number;
  skippedCount: number;
  failedCount: number;
  totalChunks: number;
  files: Array<{
    source: string;
    title: string;
    status: "indexed" | "skipped" | "failed";
    chunkCount?: number;
    error?: string;
  }>;
}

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
function isSensitiveIngestTarget(filePath: string): boolean {
  if (isSensitiveFilePath(filePath)) return true;
  try {
    return isSensitiveFilePath(realpathSync(filePath));
  } catch {
    return false;
  }
}

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function inferDocType(filePath: string): RagDocType {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".md" || ext === ".mdx") return "markdown";
  if (ext === ".json") return "json";
  if (ext === ".html" || ext === ".htm") return "html";
  return "text";
}

/**
 * Local Knowledge Base RAG Engine powered by `@mastra/rag` (`MDocument` chunking)
 * and PostgreSQL `pgvector` hybrid retrieval (`PgVectorStore`).
 */
export class MatrixRagEngine {
  private readonly store: PgVectorStore;
  private readonly allowedRoots: string[];

  constructor(store: PgVectorStore, options?: { allowedRoots?: string[] }) {
    this.store = store;
    this.allowedRoots = (options?.allowedRoots?.length
      ? options.allowedRoots
      : [process.cwd()]
    ).map((root) => resolve(root));
  }

  private async chunkDocument(
    content: string,
    docType: RagDocType,
    metadata: Record<string, unknown>,
    chunkSize = 700,
    overlap = 100,
  ): Promise<Array<{ text: string; metadata: Record<string, unknown> }>> {
    const trimmed = content.trim();
    if (!trimmed) return [];

    let mdoc: MDocument;
    switch (docType) {
      case "markdown":
        mdoc = MDocument.fromMarkdown(trimmed, metadata);
        break;
      case "json":
        mdoc = MDocument.fromJSON(trimmed, metadata);
        break;
      case "html":
        mdoc = MDocument.fromHTML(trimmed, metadata);
        break;
      default:
        mdoc = MDocument.fromText(trimmed, metadata);
        break;
    }

    try {
      const strategy =
        docType === "markdown"
          ? "markdown"
          : docType === "json"
            ? "json"
            : docType === "html"
              ? "html"
              : "recursive";

      const docs = await mdoc.chunk({
        strategy,
        maxSize: chunkSize,
        overlap,
      } as Parameters<typeof mdoc.chunk>[0]);

      const validChunks = docs
        .map((d) => ({
          text: (d.text ?? "").trim(),
          metadata: { ...metadata, ...(d.metadata ?? {}) },
        }))
        .filter((c) => c.text.length > 0);

      if (validChunks.length > 0) {
        return validChunks;
      }
    } catch {
      // Fallback to recursive chunking if specialized parser (e.g. malformed JSON/HTML) fails
      const fallbackDoc = MDocument.fromText(trimmed, metadata);
      const docs = await fallbackDoc.chunk({
        strategy: "recursive",
        maxSize: chunkSize,
        overlap,
      });
      const validChunks = docs
        .map((d) => ({
          text: (d.text ?? "").trim(),
          metadata: { ...metadata, ...(d.metadata ?? {}) },
        }))
        .filter((c) => c.text.length > 0);
      if (validChunks.length > 0) {
        return validChunks;
      }
    }

    return [{ text: trimmed, metadata }];
  }

  async ingestText(input: IngestTextInput): Promise<IngestTextResult> {
    const docType: RagDocType = input.docType ?? "markdown";
    const source = input.source?.trim() || `manual://${input.title.trim()}`;
    const contentHash = sha256(input.content);

    const existing = await this.store.getRagDocumentBySource(source);
    if (existing && existing.contentHash === contentHash) {
      return {
        document: existing,
        skipped: true,
        chunkCount: existing.chunkCount,
      };
    }

    const baseMeta: Record<string, unknown> = {
      ...(input.metadata ?? {}),
      title: input.title,
      source,
      docType,
    };

    const rawChunks = await this.chunkDocument(
      input.content,
      docType,
      baseMeta,
      input.chunkSize ?? 700,
      input.overlap ?? 100,
    );

    const document = await this.store.upsertRagDocument({
      source,
      title: input.title,
      docType,
      contentHash,
      metadata: baseMeta,
      chunks: rawChunks.map((chunk, idx) => ({
        chunkIndex: idx,
        content: chunk.text,
        metadata: chunk.metadata,
      })),
    });

    return {
      document,
      skipped: false,
      chunkCount: rawChunks.length,
    };
  }

  async ingestPath(input: IngestPathInput): Promise<IngestPathResult> {
    const absPath = resolve(input.targetPath);
    if (!existsSync(absPath)) {
      throw new Error(`Path does not exist: ${absPath}`);
    }
    assertPathInsideRoots(this.allowedRoots, absPath);

    const recursive = input.recursive ?? true;
    const maxFiles = Math.min(Math.max(input.maxFiles ?? 60, 1), 300);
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
        let entries;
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
          files.push({ source: filePath, title, status: "skipped", error: "Sensitive file" });
          continue;
        }
        assertPathInsideRoots(this.allowedRoots, filePath);
        const fstat = statSync(filePath);
        if (fstat.size === 0 || fstat.size > MAX_FILE_BYTES) {
          skippedCount += 1;
          files.push({
            source: filePath,
            title,
            status: "skipped",
            error: fstat.size === 0 ? "Empty file" : `File exceeds ${MAX_FILE_BYTES} bytes`,
          });
          continue;
        }

        const content = readFileSync(filePath, "utf8");
        if (content.includes("\u0000")) {
          skippedCount += 1;
          files.push({ source: filePath, title, status: "skipped", error: "Binary content" });
          continue;
        }

        const docType = inferDocType(filePath);
        const res = await this.ingestText({
          title,
          content,
          source: filePath,
          docType,
          chunkSize: input.chunkSize,
          overlap: input.overlap,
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

  async query(options: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
  }): Promise<RagSearchResult[]> {
    return this.store.searchRagChunks(options);
  }

  async listDocuments(limit = 100): Promise<RagDocument[]> {
    return this.store.listRagDocuments(limit);
  }

  async deleteDocument(idOrSource: string): Promise<boolean> {
    return this.store.deleteRagDocument(idOrSource);
  }

  async getStats(): Promise<RagStats> {
    return this.store.getRagStats();
  }
}
