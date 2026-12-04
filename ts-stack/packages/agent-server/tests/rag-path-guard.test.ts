import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgVectorStore } from "@matrix-agent/core-infra";
import { MatrixRagEngine } from "../src/rag/mastra-rag.ts";

describe("RAG ingest path guard", () => {
  test("rejects files outside allowed roots, including symlink escapes", async () => {
    const allowed = mkdtempSync(join(tmpdir(), "matrix-rag-allowed-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-rag-outside-"));
    const outsideFile = join(outside, "secret.md");
    writeFileSync(outsideFile, "# Secret");

    try {
      const engine = new MatrixRagEngine({} as PgVectorStore, {
        allowedRoots: [allowed],
      });

      await expect(engine.ingestPath({ targetPath: outsideFile })).rejects.toThrow(
        /outside allowed roots/,
      );

      const link = join(allowed, "leak.md");
      symlinkSync(outsideFile, link, "file");
      await expect(engine.ingestPath({ targetPath: link })).rejects.toThrow(
        /outside allowed roots/,
      );

      await expect(
        engine.ingestPath({ targetPath: join(allowed, "missing.md") }),
      ).rejects.toThrow(/does not exist/);
    } finally {
      rmSync(allowed, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
