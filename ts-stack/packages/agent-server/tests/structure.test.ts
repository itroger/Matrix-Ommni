import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeStructure } from "../src/mastra/workspace/structure.ts";

test("ast-grep locates real declarations and calls without matching comments", async () => {
  const root = mkdtempSync(join(tmpdir(), "matrix-structure-"));
  const signal = new AbortController().signal;
  try {
    writeFileSync(join(root, "demo.ts"), "// function fake() {}\nexport function run() { log(1) }");
    writeFileSync(join(root, "demo.swift"), "struct Demo {\n func run() { print(1) }\n}");
    for (const file of ["demo.ts", "demo.swift"]) {
      const result = await analyzeStructure(root, file, "symbols", "RUN", signal);
      expect(result.matches).toEqual([
        { name: "run", kind: "function_declaration", line: 2, endLine: 2 },
      ]);
      expect((await analyzeStructure(root, file, "calls", "", signal)).matches).toHaveLength(1);
    }
    expect(
      (await analyzeStructure(root, "demo.ts", "symbols", "fake", signal)).matches,
    ).toHaveLength(0);
    await expect(analyzeStructure(root, "../demo.ts", "symbols", "", signal)).rejects.toThrow();
    await expect(
      analyzeStructure(root, "demo.ts", "symbols", "", AbortSignal.abort()),
    ).rejects.toThrow();
    writeFileSync(join(root, "big.ts"), " ".repeat(524289));
    await expect(analyzeStructure(root, "big.ts", "symbols", "", signal)).rejects.toThrow(
      "512 KiB",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
