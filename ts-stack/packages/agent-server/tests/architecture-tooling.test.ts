import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TS_STACK_ROOT } from "../../../scripts/check-architecture.ts";

const BIN = join(TS_STACK_ROOT, "node_modules", ".bin");
const BIOME_CONFIG = join(TS_STACK_ROOT, "biome.json");
const DEPCRUISE_CONFIG = join(TS_STACK_ROOT, ".dependency-cruiser.cjs");
const KNIP_CONFIG = join(TS_STACK_ROOT, ".knip.json");
const JSCPD_CONFIG = join(TS_STACK_ROOT, ".jscpd.json");

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "matrix-arch-tools-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function write(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
}

function runTool(bin: string, args: string[], cwd: string) {
  return spawnSync(join(BIN, bin), args, { cwd, encoding: "utf8" });
}

describe("architecture tooling configurations", () => {
  test("Biome bans test tooling imports from production src only", () => {
    withTempDir((root) => {
      copyFileSync(BIOME_CONFIG, join(root, "biome.json"));
      write(
        join(root, "packages/agent-server/src/bad.ts"),
        `import { mock } from "bun:test";\nexport const value = mock;\n`,
      );
      write(join(root, "packages/agent-server/src/good.ts"), `export const value = 1;\n`);
      write(
        join(root, "packages/agent-server/tests/example.test.ts"),
        `import { mock } from "bun:test";\nexport const value = mock;\n`,
      );

      const bad = runTool(
        "biome",
        [
          "lint",
          "--config-path",
          "biome.json",
          "--vcs-enabled=false",
          "packages/agent-server/src/bad.ts",
        ],
        root,
      );
      expect(bad.status).not.toBe(0);
      expect(`${bad.stdout}\n${bad.stderr}`).toContain("noRestrictedImports");

      const good = runTool(
        "biome",
        [
          "lint",
          "--config-path",
          "biome.json",
          "--vcs-enabled=false",
          "packages/agent-server/src/good.ts",
          "packages/agent-server/tests/example.test.ts",
        ],
        root,
      );
      expect(good.status).toBe(0);
    });
  });

  test("dependency-cruiser detects runtime cycles and dev-only production imports", () => {
    withTempDir((root) => {
      copyFileSync(DEPCRUISE_CONFIG, join(root, ".dependency-cruiser.cjs"));
      write(
        join(root, "tsconfig.base.json"),
        `{"compilerOptions":{"target":"ES2023","module":"ESNext","moduleResolution":"bundler","noEmit":true}}\n`,
      );
      write(
        join(root, "package.json"),
        `{"name":"fixture","private":true,"workspaces":["packages/*"]}\n`,
      );
      write(
        join(root, "packages/example/package.json"),
        `{"name":"@fixture/example","version":"0.1.0","type":"module","dependencies":{},"devDependencies":{"dev-only-pkg":"1.0.0"}}\n`,
      );

      write(
        join(root, "packages/example/src/a.ts"),
        `import { b } from "./b.ts";\nexport const a = b;\n`,
      );
      write(
        join(root, "packages/example/src/b.ts"),
        `import { a } from "./a.ts";\nexport const b = a;\n`,
      );
      const runtimeCycle = runTool(
        "depcruise",
        ["packages", "--config", ".dependency-cruiser.cjs", "-T", "err", "--progress", "none"],
        root,
      );
      expect(runtimeCycle.status).not.toBe(0);
      expect(`${runtimeCycle.stdout}\n${runtimeCycle.stderr}`).toContain("no-circular-runtime");

      write(
        join(root, "packages/example/src/a.ts"),
        `import type { B } from "./b.ts";\nexport type A = B;\n`,
      );
      write(
        join(root, "packages/example/src/b.ts"),
        `import type { A } from "./a.ts";\nexport type B = A;\n`,
      );
      const typeCycle = runTool(
        "depcruise",
        ["packages", "--config", ".dependency-cruiser.cjs", "-T", "err", "--progress", "none"],
        root,
      );
      expect(typeCycle.status).toBe(0);

      write(
        join(root, "node_modules/dev-only-pkg/package.json"),
        `{"name":"dev-only-pkg","version":"1.0.0","main":"index.js"}\n`,
      );
      write(join(root, "node_modules/dev-only-pkg/index.js"), `export const value = 1;\n`);
      write(
        join(root, "packages/example/src/a.ts"),
        `import { value } from "dev-only-pkg";\nexport const a = value;\n`,
      );
      rmSync(join(root, "packages/example/src/b.ts"));
      const devOnly = runTool(
        "depcruise",
        ["packages", "--config", ".dependency-cruiser.cjs", "-T", "err", "--progress", "none"],
        root,
      );
      expect(devOnly.status).not.toBe(0);
      expect(`${devOnly.stdout}\n${devOnly.stderr}`).toContain("no-dev-dependency-in-production");
    });
  });

  test("dependency-cruiser includes production evals modules and excludes only test/script/build dirs", () => {
    withTempDir((root) => {
      copyFileSync(DEPCRUISE_CONFIG, join(root, ".dependency-cruiser.cjs"));
      write(
        join(root, "tsconfig.base.json"),
        `{"compilerOptions":{"target":"ES2023","module":"ESNext","moduleResolution":"bundler","noEmit":true}}\n`,
      );
      write(
        join(root, "package.json"),
        `{"name":"fixture","private":true,"workspaces":["packages/*"]}\n`,
      );
      write(
        join(root, "packages/example/package.json"),
        `{"name":"@fixture/example","version":"0.1.0","type":"module","dependencies":{},"devDependencies":{"dev-only-pkg":"1.0.0"}}\n`,
      );
      write(
        join(root, "node_modules/dev-only-pkg/package.json"),
        `{"name":"dev-only-pkg","version":"1.0.0","main":"index.js"}\n`,
      );
      write(join(root, "node_modules/dev-only-pkg/index.js"), `export const value = 1;\n`);

      write(
        join(root, "packages/example/tests/helper.ts"),
        `import { x } from "../src/x.ts";\nexport const testHelper = x;\n`,
      );
      write(
        join(root, "packages/example/scripts/task.ts"),
        `import { x } from "../src/x.ts";\nexport const task = x;\n`,
      );
      write(
        join(root, "packages/example/src/x.ts"),
        `import { testHelper } from "../tests/helper.ts";\nimport { task } from "../scripts/task.ts";\nexport const x = [testHelper, task];\n`,
      );

      const excluded = runTool(
        "depcruise",
        ["packages", "--config", ".dependency-cruiser.cjs", "-T", "err", "--progress", "none"],
        root,
      );
      expect(excluded.status).toBe(0);

      write(join(root, "packages/example/src/x.ts"), `export const x = 1;\n`);
      write(
        join(root, "packages/example/src/mastra/evals/a.ts"),
        `import { b } from "./b.ts";\nexport const a = b;\n`,
      );
      write(
        join(root, "packages/example/src/mastra/evals/b.ts"),
        `import { a } from "./a.ts";\nexport const b = a;\n`,
      );

      const evalCycle = runTool(
        "depcruise",
        ["packages", "--config", ".dependency-cruiser.cjs", "-T", "err", "--progress", "none"],
        root,
      );
      expect(evalCycle.status).not.toBe(0);
      expect(`${evalCycle.stdout}\n${evalCycle.stderr}`).toContain("no-circular-runtime");

      write(
        join(root, "packages/example/src/mastra/evals/a.ts"),
        `import { value } from "dev-only-pkg";\nexport const a = value;\n`,
      );
      rmSync(join(root, "packages/example/src/mastra/evals/b.ts"));
      const evalDevOnly = runTool(
        "depcruise",
        ["packages", "--config", ".dependency-cruiser.cjs", "-T", "err", "--progress", "none"],
        root,
      );
      expect(evalDevOnly.status).not.toBe(0);
      expect(`${evalDevOnly.stdout}\n${evalDevOnly.stderr}`).toContain(
        "no-dev-dependency-in-production",
      );
    });
  });

  test("Knip detects unused dependencies and unused production files", () => {
    withTempDir((root) => {
      copyFileSync(KNIP_CONFIG, join(root, ".knip.json"));
      write(
        join(root, "package.json"),
        `{"name":"fixture","private":true,"type":"module","scripts":{"start":"bun src/index.ts"},"dependencies":{"used-pkg":"1.0.0","unused-pkg":"1.0.0"}}\n`,
      );
      write(
        join(root, "node_modules/used-pkg/package.json"),
        `{"name":"used-pkg","version":"1.0.0","main":"index.js"}\n`,
      );
      write(join(root, "node_modules/used-pkg/index.js"), `export const value = 1;\n`);
      write(join(root, "src/index.ts"), `import { value } from "used-pkg";\nconsole.log(value);\n`);
      write(join(root, "src/unused.ts"), `export const unused = 1;\n`);

      const result = runTool("knip", ["--config", ".knip.json", "--no-progress"], root);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain("unused-pkg");
      expect(output).toContain("src/unused.ts");
    });
  });

  test("jscpd detects newly introduced duplicates against the baseline", () => {
    withTempDir((root) => {
      copyFileSync(JSCPD_CONFIG, join(root, ".jscpd.json"));
      write(join(root, ".jscpd-baseline.json"), `{"version":2,"fingerprints":{}}\n`);
      const body = Array.from(
        { length: 12 },
        (_, index) =>
          `  value = Math.max(value, input + ${index});\n  if (value > 100) value = 100;\n`,
      ).join("");
      const source = (name: string) =>
        `export function ${name}(input: number): number {\n  let value = input;\n${body}  return value;\n}\n`;
      write(join(root, "packages/example/src/one.ts"), source("first"));
      write(join(root, "packages/example/src/two.ts"), source("second"));

      const result = runTool(
        "jscpd",
        [
          "packages",
          "--config",
          ".jscpd.json",
          "--baseline",
          ".jscpd-baseline.json",
          "--new-only",
          "--fail-on-new-clones",
        ],
        root,
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.status).not.toBe(0);
      expect(output).toContain("Clone found");
    });
  });
});
