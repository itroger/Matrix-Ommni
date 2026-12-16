import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { EmbeddingProvider, loadCoreConfig, type MatrixPostgresStore } from "@matrix-agent/core-infra";
import { MatrixRagEngine } from "../src/rag/mastra-rag.ts";
import { InMemoryRagVectorStore } from "./helpers/in-memory-rag-vector-store.ts";

describe("RAG ingest path guard", () => {
  test("rejects files outside allowed roots, including symlink escapes", async () => {
    const allowed = mkdtempSync(join(tmpdir(), "matrix-rag-allowed-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-rag-outside-"));
    const outsideFile = join(outside, "secret.md");
    writeFileSync(outsideFile, "# Secret");

    try {
      const engine = new MatrixRagEngine({} as MatrixPostgresStore, {
        allowedRoots: [allowed],
        vectorStore: new InMemoryRagVectorStore(),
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

  test("refuses to ingest sensitive files even inside allowed roots", async () => {
    const allowed = mkdtempSync(join(tmpdir(), "matrix-rag-allowed-"));
    // Minimal store stub so recursive ingestion can mark files as "indexed".
    const store = {
      getRagDocumentBySource: async () => null,
      upsertRagDocument: async (doc: Record<string, unknown> & { chunkCount: number }) => ({
        ...doc,
        chunkCount: doc.chunkCount,
      }),
    } as unknown as MatrixPostgresStore;
    try {
      const engine = new MatrixRagEngine(store, {
        allowedRoots: [allowed],
        embedder: new EmbeddingProvider(loadCoreConfig({ EMBEDDING_API_KEY: "" })),
        vectorStore: new InMemoryRagVectorStore(),
      });

      // Directly-targeted secrets must be rejected before anything is read.
      for (const name of [
        ".env",
        ".env.local",
        "id_ed25519",
        "server.pem",
        "server.key",
        ".npmrc",
      ]) {
        const secretPath = join(allowed, name);
        writeFileSync(secretPath, "super-secret-material");
        await expect(engine.ingestPath({ targetPath: secretPath })).rejects.toThrow(
          /sensitive file/,
        );
      }

      // Generic-named credential stores are caught by path-suffix rules even
      // though their basenames ("config", "opencode.json", "credentials")
      // look benign.
      mkdirSync(join(allowed, ".kube"), { recursive: true });
      writeFileSync(join(allowed, ".kube", "config"), "kube-token");
      await expect(
        engine.ingestPath({ targetPath: join(allowed, ".kube", "config") }),
      ).rejects.toThrow(/sensitive file/);

      mkdirSync(join(allowed, ".config", "opencode"), { recursive: true });
      writeFileSync(
        join(allowed, ".config", "opencode", "opencode.json"),
        '{"providers":{"deepseek-direct":{"settings":{"apiKey":"sk-leak"}}}}',
      );
      await expect(
        engine.ingestPath({ targetPath: join(allowed, ".config", "opencode", "opencode.json") }),
      ).rejects.toThrow(/sensitive file/);

      mkdirSync(join(allowed, ".aws"), { recursive: true });
      writeFileSync(join(allowed, ".aws", "credentials"), "[default]\naws_access_key_id=x");
      await expect(
        engine.ingestPath({ targetPath: join(allowed, ".aws", "credentials") }),
      ).rejects.toThrow(/sensitive file/);

      // A benign-named symlink inside the roots that points at a secret is
      // still blocked (realpath is checked, not just the link name).
      const secretLink = join(allowed, "notes.md");
      symlinkSync(join(allowed, ".env"), secretLink, "file");
      await expect(engine.ingestPath({ targetPath: secretLink })).rejects.toThrow(
        /sensitive file/,
      );

      // Recursive ingestion skips sensitive files instead of failing the run.
      writeFileSync(join(allowed, "readme.md"), "# Safe content");
      const result = await engine.ingestPath({ targetPath: allowed, recursive: true });
      const secretNames = new Set([".env", ".env.local", "id_ed25519", "server.pem"]);
      const ingested = result.files.filter((f) => f.status === "indexed");
      expect(ingested.every((f) => !secretNames.has(basename(f.source)))).toBe(true);
      expect(ingested.some((f) => basename(f.source) === "readme.md")).toBe(true);
      // `.env.example` matches the shared `.env*` sensitive pattern and must
      // not be vectorized either.
      writeFileSync(join(allowed, ".env.example"), "EXAMPLE=not-a-secret");
      const withExample = await engine.ingestPath({ targetPath: allowed, recursive: true });
      expect(
        withExample.files.some((f) => basename(f.source) === ".env.example"),
      ).toBe(false);
    } finally {
      rmSync(allowed, { recursive: true, force: true });
    }
  });
});
