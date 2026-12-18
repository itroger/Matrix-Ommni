import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLookup, lspTool } from "../src/mastra/workspace/lsp.ts";

let root: string;
const request = {
  path: "main.ts",
  related: ["lib.ts"],
  line: 2,
  column: 1,
  query: "definition",
} as const;
let lookup: ReturnType<typeof createLookup>;
const run = (options = {}, signal?: AbortSignal) =>
  (signal ? createLookup(root, signal) : lookup)({
    ...request,
    related: [...request.related],
    ...options,
  });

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
  expect((await run({ query: "references" })).matches).toContainEqual({
    path: "lib.ts",
    line: 2,
    column: 14,
  });
  expect((await run({ related: [] })).matches.some((item) => item.path === "lib.ts")).toBe(false);
});

test("LSP bounds results and rejects invalid positions", async () => {
  writeFileSync(join(root, "main.ts"), `const a = 1;\n${"a;\n".repeat(100)}`);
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

test("LSP queries JavaScript references across multiple files offline", async () => {
  writeFileSync(join(root, "main.js"), 'import { answer } from "./lib.js";\nanswer;');
  writeFileSync(join(root, "lib.js"), "export const answer = 42;");
  const result = await run({ path: "main.js", related: ["lib.js"], query: "references" });
  expect(result.matches).toContainEqual({ path: "lib.js", line: 1, column: 14 });
  expect(result.matches.some((item) => item.path === "main.js")).toBe(true);
});

test("LSP falls back to the local worker without OpenCode or an external language server", async () => {
  const tool = lspTool(root, new AbortController().signal);
  const result = await tool.execute!(
    { path: "main.ts", related: ["lib.ts"], query: "definition", line: 2, column: 1 },
    {} as never,
  );
  expect(result).toEqual({ truncated: false, matches: [{ path: "lib.ts", line: 1, column: 14 }] });
});

test("LSP keeps Workspace data isolated between roots", async () => {
  const other = mkdtempSync(join(tmpdir(), "matrix-lsp-other-"));
  try {
    writeFileSync(join(other, "main.ts"), 'import { answer } from "./lib";\nanswer;');
    writeFileSync(join(other, "lib.ts"), "\nexport const answer = 0;");
    const otherLookup = createLookup(other, new AbortController().signal);
    expect((await run()).matches).toEqual([{ path: "lib.ts", line: 1, column: 14 }]);
    expect((await otherLookup(request)).matches).toEqual([{ path: "lib.ts", line: 2, column: 14 }]);
  } finally {
    rmSync(other, { recursive: true, force: true });
  }
});

test("LSP terminates the worker after every query and on timeout", async () => {
  const OriginalWorker = globalThis.Worker;
  let terminated = 0;
  class TrackingWorker extends OriginalWorker {
    terminate() {
      terminated += 1;
      return super.terminate();
    }
  }
  globalThis.Worker = TrackingWorker as unknown as typeof Worker;
  try {
    await createLookup(root, new AbortController().signal)(request);
    expect(terminated).toBe(1);
  } finally {
    globalThis.Worker = OriginalWorker;
  }

  let silentTerminated = 0;
  class SilentWorker extends EventTarget {
    postMessage() {}
    terminate() {
      silentTerminated += 1;
    }
  }
  const originalTimeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout")!;
  globalThis.Worker = SilentWorker as unknown as typeof Worker;
  Object.defineProperty(AbortSignal, "timeout", {
    configurable: true,
    writable: true,
    value: () => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 20);
      return controller.signal;
    },
  });
  try {
    await expect(run({ query: "references" })).rejects.toThrow(/timed out/);
    expect(silentTerminated).toBe(1);
  } finally {
    Object.defineProperty(AbortSignal, "timeout", originalTimeout);
    globalThis.Worker = OriginalWorker;
  }
  expect((await run()).matches[0]?.path).toBe("lib.ts");
});
