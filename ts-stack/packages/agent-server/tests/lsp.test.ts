import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLookup } from "../src/workspace/lsp.ts";

let root: string;
const request = { path: "main.ts", related: ["lib.ts"], line: 2, column: 1, query: "definition" } as const;
let lookup: ReturnType<typeof createLookup>;
const run = (options = {}, signal?: AbortSignal) =>
  (signal ? createLookup(root, signal) : lookup)({ ...request, related: [...request.related], ...options });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "matrix-lsp-"));
  lookup = createLookup(root, new AbortController().signal);
  writeFileSync(join(root, "main.ts"), 'import { answer } from "./lib";\nanswer;');
  writeFileSync(join(root, "lib.ts"), "export const answer = 42;");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("LSP resolves imports and tracks fresh snapshots", async () => {
  expect((await run()).matches).toEqual([{ path: "lib.ts", line: 1, column: 14 }]);
  expect((await run()).matches[0]?.line).toBe(1);
  writeFileSync(join(root, "lib.ts"), "\nexport const answer = 0;");
  expect((await run()).matches[0]?.line).toBe(2);
  expect((await run({ query: "references" })).matches).toContainEqual({ path: "lib.ts", line: 2, column: 14 });
  expect((await run({ related: [] })).matches.some(item => item.path === "lib.ts")).toBe(false);
});

test("LSP bounds results and rejects invalid positions", async () => {
  writeFileSync(join(root, "main.ts"), "const a = 1;\n" + "a;\n".repeat(100));
  const result = await run({ query: "references" });
  expect(result.matches.length).toBe(80);
  expect(result.truncated).toBe(true);
  await expect(run({ column: 90 })).rejects.toThrow("Invalid source position");
});

test("cancelling an active query does not poison subsequent requests", async () => {
  const controller = new AbortController();
  const pending = run({}, controller.signal);
  setTimeout(() => controller.abort(new Error("stopped")), 10);
  await expect(pending).rejects.toThrow("stopped");
  expect((await run()).matches[0]?.path).toBe("lib.ts");
});

test("LSP rejects links, oversized files, traversal and cancellation", async () => {
  symlinkSync(join(root, "lib.ts"), join(root, "alias.ts"));
  await expect(run({ related: ["alias.ts"] })).rejects.toThrow("Linked");
  await expect(run({ related: ["../outside.ts"] })).rejects.toThrow();
  writeFileSync(join(root, "lib.ts"), "x".repeat(524289));
  await expect(run()).rejects.toThrow("oversized");
  await expect(run({}, AbortSignal.abort(new Error("cancelled")))).rejects.toThrow("cancelled");
});
