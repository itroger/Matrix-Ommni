import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkCompatRegistryIntegrity,
  checkCustomRuntimeBoundaries,
  checkDirectMastraTableAccess,
  checkDuplicateContractTypes,
  checkOpenCodeSdkImports,
  checkOpenCodeSdkManifests,
  checkProductionTestDoubles,
  makeSourceRecord,
  runArchitectureChecks,
} from "../../../scripts/check-architecture.ts";

function record(path: string, text: string) {
  const workspace = path.split("/").slice(0, 2).join("/");
  return makeSourceRecord(path, text, workspace);
}

function withTempDir(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "matrix-arch-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("architecture constraint checks", () => {
  test("rejects production mock model declarations", () => {
    const bad = record(
      "packages/agent-server/src/example.ts",
      `export class FakeLanguageModel {}
export const mockModel = { doStream: async () => undefined };
`,
    );
    const rules = checkProductionTestDoubles(bad).map((v) => v.message);
    expect(rules.some((message) => message.includes("FakeLanguageModel"))).toBe(true);
    expect(rules.some((message) => message.includes("mockModel"))).toBe(true);

    const clean = record(
      "packages/agent-server/src/clean.ts",
      `export function listInMemoryPending(): string[] { return []; }
export const toolName = "mastra_workspace_read_file";
`,
    );
    expect(checkProductionTestDoubles(clean)).toEqual([]);
  });

  test("rejects direct Mastra table SQL and Drizzle table definitions without flagging columns/tool ids", () => {
    const bad = record(
      "packages/agent-server/src/bad.ts",
      `const q = "SELECT * FROM mastra_threads WHERE id = $1";
const table = pgTable("mastra_messages", {});
`,
    );
    const violations = checkDirectMastraTableAccess(bad);
    expect(violations).toHaveLength(2);
    expect(violations.every((v) => v.rule === "no-direct-mastra-tables")).toBe(true);

    const clean = record(
      "packages/core-infra/src/db/schema.ts",
      `const col = "mastra_thread_id";
const tool = "mastra_workspace_read_file";
const q = "SELECT * FROM sessions WHERE mastra_thread_id = $1";
`,
    );
    expect(checkDirectMastraTableAccess(clean)).toEqual([]);
  });

  test("rejects duplicate declarations of generated contract names", () => {
    const generatedNames = new Set(["Session", "RagDocType"]);
    const duplicate = record(
      "packages/agent-server/src/dup.ts",
      `export interface Session { id: string }
export type RagDocType = "markdown" | "text";
`,
    );
    expect(checkDuplicateContractTypes(duplicate, generatedNames)).toHaveLength(2);

    const reexport = record(
      "packages/shared-types/src/index.ts",
      `export type { Session } from "./generated/contracts.ts";
`,
    );
    expect(checkDuplicateContractTypes(reexport, generatedNames)).toEqual([]);
  });

  test("confines direct OpenCode SDK imports and manifests to agent-server adapter", () => {
    const leaked = record(
      "packages/agent-server/src/routes/leak.ts",
      `import { OpenCode } from "@opencode/client";\nexport const x = OpenCode;\n`,
    );
    expect(checkOpenCodeSdkImports(leaked)).toHaveLength(1);

    const adapter = record(
      "packages/agent-server/src/opencode/client/sdk.ts",
      `import { OpenCode } from "@opencode/client";\nexport const x = OpenCode;\n`,
    );
    expect(checkOpenCodeSdkImports(adapter)).toEqual([]);

    const manifestViolations = checkOpenCodeSdkManifests([
      {
        path: "packages/agent-server/package.json",
        manifest: { dependencies: { "@opencode/client": "2.6.3" } },
      },
      {
        path: "apps/web/package.json",
        manifest: { dependencies: { "@opencode/client": "2.6.3" } },
      },
    ]);
    expect(manifestViolations).toHaveLength(1);
    expect(manifestViolations[0]?.file).toBe("apps/web/package.json");
  });

  test("requires every Mastra compat workaround to be registered with tests and delete conditions", () => {
    withTempDir((root) => {
      const compatDir = join(root, "packages/agent-server/src/mastra/compat");
      const testsDir = join(root, "packages/agent-server/tests");
      mkdirSync(compatDir, { recursive: true });
      mkdirSync(testsDir, { recursive: true });
      writeFileSync(join(compatDir, "patch.ts"), "export const patch = 1;\n");
      writeFileSync(join(testsDir, "patch.test.ts"), "// test\n");

      const baseModule = {
        id: "patch",
        file: "src/mastra/compat/patch.ts",
        verified: "@mastra/core@1.90.0",
        reason: "Native API lacks feature X.",
        businessScenario: "Matrix scenario depends on X.",
        obsoleteWhen: "Native API covers feature X.",
        tests: "tests/patch.test.ts",
      };

      expect(
        checkCompatRegistryIntegrity({
          root,
          modules: [baseModule],
          verifiedVersions: { "@mastra/core": "1.90.0" },
        }),
      ).toEqual([]);

      writeFileSync(join(compatDir, "index.ts"), 'export * from "./patch.ts";\n');
      const unregistered = checkCompatRegistryIntegrity({
        root,
        modules: [],
        verifiedVersions: { "@mastra/core": "1.90.0" },
      });
      expect(unregistered.some((v) => v.message.includes("patch.ts"))).toBe(true);

      expect(unregistered.some((v) => v.file.endsWith("/compat/index.ts"))).toBe(true);

      const missingTest = checkCompatRegistryIntegrity({
        root,
        modules: [{ ...baseModule, tests: "tests/missing.test.ts" }],
        verifiedVersions: { "@mastra/core": "1.90.0" },
      });
      expect(missingTest.some((v) => v.message.includes("missing.test.ts"))).toBe(true);

      const missingFields = checkCompatRegistryIntegrity({
        root,
        modules: [{ ...baseModule, obsoleteWhen: "" }],
        verifiedVersions: { "@mastra/core": "1.90.0" },
      });
      expect(missingFields.some((v) => v.message.includes("obsoleteWhen"))).toBe(true);
    });
  });

  test("blocks raw LLM loops, raw generation imports, and custom workflow engines", () => {
    const loop = record(
      "packages/agent-server/src/loop.ts",
      `import { streamText } from "ai";
export async function run(agent) {
  while (true) {
    const result = await agent.stream({ messages: [] });
    if (!result) break;
  }
}
`,
    );
    const rules = checkCustomRuntimeBoundaries(loop).map((v) => v.rule);
    expect(rules).toContain("no-custom-agent-loop");

    const workflow = record(
      "packages/agent-server/src/workflow.ts",
      `import { createWorkflow } from "@mastra/core/workflows";
export const w = createWorkflow({ id: "custom" });
`,
    );
    expect(
      checkCustomRuntimeBoundaries(workflow).some((v) => v.rule === "no-custom-workflow-engine"),
    ).toBe(true);

    const nativeWorkflow = record(
      "packages/agent-server/src/mastra/workflows/ok.ts",
      `import { createWorkflow, createStep } from "@mastra/core/workflows";
export const w = createWorkflow({ id: "ok" });
export const s = createStep({ id: "s" });
`,
    );
    expect(
      checkCustomRuntimeBoundaries(nativeWorkflow).some(
        (v) => v.rule === "no-custom-workflow-engine",
      ),
    ).toBe(false);

    const nativeEventedWorkflow = record(
      "packages/agent-server/src/mastra/workflows/evented.ts",
      `import { createWorkflow, createStep } from "@mastra/core/workflows/evented";
export const w = createWorkflow({ id: "evented" });
export const s = createStep({ id: "s" });
`,
    );
    expect(
      checkCustomRuntimeBoundaries(nativeEventedWorkflow).some(
        (v) => v.rule === "no-custom-workflow-engine",
      ),
    ).toBe(false);

    const eventedWorkflowOutsideRegistry = record(
      "packages/agent-server/src/evented.ts",
      `import { createWorkflow } from "@mastra/core/workflows/evented";
export const w = createWorkflow({ id: "evented" });
`,
    );
    expect(
      checkCustomRuntimeBoundaries(eventedWorkflowOutsideRegistry).some(
        (v) => v.rule === "no-custom-workflow-engine",
      ),
    ).toBe(true);

    const customImport = record(
      "packages/agent-server/src/custom.ts",
      `import { createWorkflow } from "./my-engine.ts";
export const w = createWorkflow({});
`,
    );
    expect(
      checkCustomRuntimeBoundaries(customImport).some(
        (v) => v.rule === "no-custom-workflow-engine",
      ),
    ).toBe(true);
  });

  test("current repository satisfies all architecture constraints", () => {
    expect(runArchitectureChecks()).toEqual([]);
  });
});
