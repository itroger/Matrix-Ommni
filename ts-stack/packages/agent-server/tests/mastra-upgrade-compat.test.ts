import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { Mastra } from "@mastra/core";
import { TokenLimiterProcessor } from "@mastra/core/processors";
import {
  evaluateMastraCompatAudit,
  MASTRA_COMPAT_MODULES,
  type MastraCompatPackage,
  probeMastraCompat,
  VERIFIED_MASTRA_VERSIONS,
} from "../src/mastra/compat/registry.ts";
import { MatrixTokenLimiter } from "../src/mastra/compat/token-limiter.ts";
import { registerMatrixInternalWorkflows } from "../src/mastra/compat/internal-workflow.ts";
import { scoreTracesWorkflow } from "@mastra/core/evals/scoreTraces";

const requireFromServer = createRequire(import.meta.url);

function installedVersion(pkg: MastraCompatPackage): string {
  return (requireFromServer(`${pkg}/package.json`) as { version: string }).version;
}

describe("Mastra upgrade compatibility baseline", () => {
  test("installed Mastra versions match the verified compatibility baseline", () => {
    for (const [pkg, verified] of Object.entries(VERIFIED_MASTRA_VERSIONS)) {
      const installed = installedVersion(pkg as MastraCompatPackage);
      expect(
        installed,
        `${pkg} changed from verified ${verified} to ${installed}; run \`bun run mastra:compat\`, re-audit src/mastra/compat/*, then update VERIFIED_MASTRA_VERSIONS.`,
      ).toBe(verified);
    }
  });

  test("every compatibility workaround still has a registered module and probe", async () => {
    const probes = await probeMastraCompat();
    expect(probes.map((probe) => probe.id).sort()).toEqual(
      MASTRA_COMPAT_MODULES.map((module) => module.id).sort(),
    );
    for (const module of MASTRA_COMPAT_MODULES) {
      expect(module.verified.length).toBeGreaterThan(10);
      expect(module.reason.length).toBeGreaterThan(20);
      expect(module.businessScenario.length).toBeGreaterThan(20);
      expect(module.obsoleteWhen.length).toBeGreaterThan(20);
      expect(module.tests.length).toBeGreaterThan(20);
    }
  });

  test("no compatibility workaround is obsolete or broken against installed Mastra", async () => {
    const probes = await probeMastraCompat();
    for (const probe of probes) {
      const module = MASTRA_COMPAT_MODULES.find((candidate) => candidate.id === probe.id);
      if (probe.status === "obsolete") {
        throw new Error(
          `Mastra compat module "${probe.id}" (${module?.file}) is now covered natively: ${probe.detail}. Delete the compatibility code and update the registry.`,
        );
      }
      if (probe.status === "broken") {
        throw new Error(
          `Mastra compat module "${probe.id}" (${module?.file}) no longer matches installed API: ${probe.detail}. Re-audit the workaround.`,
        );
      }
      expect(probe.status).toBe("needed");
    }
  });

  test("synthetic version drift and obsolete/broken patches produce actionable audit errors", async () => {
    const baseline = Object.fromEntries(
      Object.keys(VERIFIED_MASTRA_VERSIONS).map((pkg) => [
        pkg,
        installedVersion(pkg as MastraCompatPackage),
      ]),
    ) as Record<MastraCompatPackage, string>;
    const probes = await probeMastraCompat();

    const drifted = evaluateMastraCompatAudit({
      installed: { ...baseline, "@mastra/core": "99.0.0" },
      probes,
    });
    expect(drifted.ok).toBe(false);
    expect(drifted.failures.join("\n")).toContain("@mastra/core");
    expect(drifted.failures.join("\n")).toContain(
      `verified=${VERIFIED_MASTRA_VERSIONS["@mastra/core"]}`,
    );
    expect(drifted.failures.join("\n")).toContain("installed=99.0.0");
    expect(drifted.failures.join("\n")).toContain("Re-audit compat modules");

    const obsolete = evaluateMastraCompatAudit({
      installed: baseline,
      probes: probes.map((probe) =>
        probe.id === "token-limiter"
          ? { ...probe, status: "obsolete" as const, detail: "Native handles all cases" }
          : probe,
      ),
    });
    expect(obsolete.ok).toBe(false);
    const obsoleteMessage = obsolete.failures.join("\n");
    expect(obsoleteMessage).toContain("OBSOLETE: token-limiter");
    expect(obsoleteMessage).toContain("src/mastra/compat/token-limiter.ts");
    expect(obsoleteMessage).toContain("Cleanup candidate");
    expect(obsoleteMessage).toContain("Native TokenLimiterProcessor");

    const broken = evaluateMastraCompatAudit({
      installed: baseline,
      probes: probes.filter((probe) => probe.id !== "pg-vector-halfvec"),
    });
    expect(broken.ok).toBe(false);
    expect(broken.failures.join("\n")).toContain("BROKEN: pg-vector-halfvec");
    expect(broken.failures.join("\n")).toContain("No probe registered");
    expect(broken.failures.join("\n")).toContain("src/mastra/compat/pg-vector.ts");
  });

  test("compat patches and native implementations are compared on the same inputs", async () => {
    const probes = await probeMastraCompat();
    const probeStatus = (id: string) => probes.find((probe) => probe.id === id)?.status;
    expect(probeStatus("token-limiter")).toBe("needed");
    expect(probeStatus("pg-vector-halfvec")).toBe("needed");
    expect(probeStatus("internal-workflow")).toBe("needed");
    expect(probeStatus("embedding-model")).toBeUndefined();

    const prompt = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "denied",
            toolName: "shell_exec",
            output: { type: "execution-denied", reason: "User rejected" },
          },
          {
            type: "tool-result",
            toolCallId: "legacy",
            toolName: "notes_list",
            output: { notes: ["A"] },
          },
        ],
      },
    ] as any;

    // Native implementation still cannot consume the same prompt shape safely.
    const native = new TokenLimiterProcessor({ limit: 400, trimMode: "contiguous" });
    let nativeFailed = false;
    let nativeLegacyNormalized = false;
    try {
      const result = await native.processLLMRequest({ prompt } as any);
      nativeLegacyNormalized =
        (result?.prompt?.[0] as any)?.content?.[1]?.output?.type === "json";
    } catch {
      nativeFailed = true;
    }
    expect(nativeFailed || !nativeLegacyNormalized).toBe(true);

    // Matrix patch handles the exact same prompt and restores execution-denied.
    const patched = new MatrixTokenLimiter({ limit: 400, trimMode: "contiguous" });
    const patchedResult = await patched.processLLMRequest({ prompt } as any);
    expect((patchedResult?.prompt?.[0] as any)?.content?.[0]?.output).toEqual({
      type: "execution-denied",
      reason: "User rejected",
    });
    expect((patchedResult?.prompt?.[0] as any)?.content?.[1]?.output).toEqual({
      type: "json",
      value: { notes: ["A"] },
    });

    // Internal scoreTraces workflow still requires the internal registry hook.
    const mastra = new Mastra({});
    expect(mastra.__hasInternalWorkflow(scoreTracesWorkflow.id)).toBe(false);
    registerMatrixInternalWorkflows(mastra);
    expect(mastra.__hasInternalWorkflow(scoreTracesWorkflow.id)).toBe(true);
  });
});
