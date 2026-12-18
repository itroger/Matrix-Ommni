import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLookup } from "../src/mastra/workspace/lsp.ts";

const root = mkdtempSync(join(tmpdir(), "matrix-bench-"));
try {
  writeFileSync(join(root, "lib.ts"), "export const value = 1;");
  const files = Array.from({ length: 20 }, (_, i) => "file" + i + ".ts");
  for (const path of files)
    writeFileSync(join(root, path), 'import { value } from "./lib";\nvalue;');
  const input = {
    path: "lib.ts",
    related: files,
    query: "references" as const,
    line: 1,
    column: 14,
  };
  const signal = new AbortController().signal;
  const lookup = createLookup(root, signal);
  for (const mode of ["cold", "cached"]) {
    const times: number[] = [];
    for (let i = 0; i < 21; i++) {
      const start = performance.now();
      const result = await (mode === "cold" ? createLookup(root, signal) : lookup)(input);
      if (result.matches.length !== 41) throw new Error("Incomplete references");
      if (i) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    console.log(mode, {
      samples: times.length,
      p50_ms: times[9]!.toFixed(2),
      p95_ms: times[18]!.toFixed(2),
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
