import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import {
  MASTRA_COMPAT_MODULES,
  type MastraCompatPackage,
  probeMastraCompat,
  VERIFIED_MASTRA_VERSIONS,
} from "../src/mastra/compat/registry.ts";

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
      expect(module.reason.length).toBeGreaterThan(20);
      expect(module.obsoleteWhen.length).toBeGreaterThan(20);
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
});
