import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertPathInsideRoots,
  isPathInsideRoot,
  isSafeReadOnlyShellCommand,
  loadCoreConfig,
  resolveInsideRoot,
} from "@matrix-agent/core-infra";

describe("workspace and RAG path guards", () => {
  test("allows paths inside the workspace and rejects traversal", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-workspace-"));
    try {
      expect(resolveInsideRoot(root, "src/app.ts")).toBe(join(root, "src/app.ts"));
      expect(resolveInsideRoot(root, ".")).toBe(root);
      expect(() => resolveInsideRoot(root, "../secret.txt")).toThrow(/escapes the active workspace/);
      expect(() => resolveInsideRoot(root, "/etc/passwd")).toThrow(/escapes the active workspace/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects symlinks that escape the workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "top secret");
      symlinkSync(outside, join(root, "escape"), "dir");
      expect(() => resolveInsideRoot(root, "escape/secret.txt")).toThrow(/via symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("limits RAG ingestion to configured roots", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-rag-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-rag-outside-"));
    try {
      const doc = join(root, "notes.md");
      const secret = join(outside, "secret.md");
      writeFileSync(doc, "# Notes");
      writeFileSync(secret, "# Secret");

      expect(assertPathInsideRoots([root], doc)).toBe(doc);
      expect(() => assertPathInsideRoots([root], secret)).toThrow(/outside allowed roots/);
      symlinkSync(secret, join(root, "leak.md"), "file");
      expect(() => assertPathInsideRoots([root], join(root, "leak.md"))).toThrow(
        /outside allowed roots/,
      );
      expect(isPathInsideRoot(root, doc)).toBe(true);
      expect(isPathInsideRoot(root, secret)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("shell command policy", () => {
  test("allows simple read-only commands with relative paths", () => {
    expect(isSafeReadOnlyShellCommand("ls -la")).toBe(true);
    expect(isSafeReadOnlyShellCommand("git status --short")).toBe(true);
    expect(isSafeReadOnlyShellCommand("git diff --stat -- .")).toBe(true);
    expect(isSafeReadOnlyShellCommand("git log --pretty=format:%h")).toBe(true);
    expect(isSafeReadOnlyShellCommand("rg TODO src")).toBe(true);
    expect(isSafeReadOnlyShellCommand("cat README.md")).toBe(true);
  });

  test("requires approval for writes, composition, escapes, and absolute paths", () => {
    expect(isSafeReadOnlyShellCommand("bun run build")).toBe(false);
    expect(isSafeReadOnlyShellCommand("rm -rf dist")).toBe(false);
    expect(isSafeReadOnlyShellCommand("ls; rm -rf /")).toBe(false);
    expect(isSafeReadOnlyShellCommand("cat /etc/passwd")).toBe(false);
    expect(isSafeReadOnlyShellCommand("cat ../../secret")).toBe(false);
    expect(isSafeReadOnlyShellCommand("git push --force")).toBe(false);
    expect(isSafeReadOnlyShellCommand("git branch -D main")).toBe(false);
    expect(isSafeReadOnlyShellCommand("git diff --output=patch.diff")).toBe(false);
    expect(isSafeReadOnlyShellCommand("rg --pre 'cat' pattern")).toBe(false);
    expect(isSafeReadOnlyShellCommand("echo $(whoami)")).toBe(false);
  });

  test("allows read-only branch listing flags", () => {
    expect(isSafeReadOnlyShellCommand("git branch")).toBe(true);
    expect(isSafeReadOnlyShellCommand("git branch -a")).toBe(true);
    expect(isSafeReadOnlyShellCommand("git branch --show-current")).toBe(true);
  });
});

describe("secure server defaults", () => {
  test("binds loopback, restricts browser origins, and enables local MLX via OpenCode by default", () => {
    const config = loadCoreConfig({});
    expect(config.OMNI_HOST).toBe("127.0.0.1");
    expect(config.OMNI_ALLOWED_ORIGINS).toContain("http://localhost:3001");
    expect(config.OMNI_ALLOWED_ORIGINS).toContain("http://127.0.0.1:3001");
    expect(config.OPENCODE_LOCAL_MLX).toBe(true);
    expect(config.OMNI_RAG_ALLOWED_ROOTS).toEqual([]);
  });

  test("allows opting out of local MLX via OpenCode explicitly", () => {
    const config = loadCoreConfig({ OPENCODE_LOCAL_MLX: "false" });
    expect(config.OPENCODE_LOCAL_MLX).toBe(false);
  });
});
