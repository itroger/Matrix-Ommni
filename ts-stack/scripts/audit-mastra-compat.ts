#!/usr/bin/env bun
/**
 * Mastra upgrade compatibility audit (AGENTS.md Rule 16).
 *
 * Run after every Mastra upgrade:
 *   bun run scripts/audit-mastra-compat.ts
 *   bun run scripts/audit-mastra-compat.ts --json
 *
 * Exit code 1 when:
 * - an installed Mastra package differs from the verified baseline (re-audit
 *   and update `VERIFIED_MASTRA_VERSIONS`), or
 * - a compatibility workaround is now covered natively and should be deleted,
 *   or no longer matches the installed API.
 */
import { createRequire } from "node:module";
import { resolve } from "node:path";
import {
  MASTRA_COMPAT_MODULES,
  type MastraCompatPackage,
  probeMastraCompat,
  VERIFIED_MASTRA_VERSIONS,
} from "../packages/agent-server/src/mastra/compat/registry.ts";

const json = process.argv.includes("--json");
const requireFromServer = createRequire(
  resolve(import.meta.dir, "../packages/agent-server/package.json"),
);

const installed = Object.fromEntries(
  Object.keys(VERIFIED_MASTRA_VERSIONS).map((pkg) => [
    pkg,
    (requireFromServer(`${pkg}/package.json`) as { version: string }).version,
  ]),
) as Record<MastraCompatPackage, string>;

const versionDrift = Object.entries(VERIFIED_MASTRA_VERSIONS)
  .filter(([pkg, verified]) => installed[pkg as MastraCompatPackage] !== verified)
  .map(([pkg, verified]) => ({
    package: pkg,
    verified,
    installed: installed[pkg as MastraCompatPackage],
  }));

const probes = await probeMastraCompat();
const probeById = new Map(probes.map((probe) => [probe.id, probe]));
const modules = MASTRA_COMPAT_MODULES.map((module) => ({
  ...module,
  probe: probeById.get(module.id) ?? {
    id: module.id,
    status: "broken" as const,
    detail: "No probe registered for this compatibility module",
  },
}));

const failures = [
  ...versionDrift.map(
    (drift) =>
      `Version drift: ${drift.package} verified=${drift.verified} installed=${drift.installed}. Re-audit compat modules and update the registry baseline.`,
  ),
  ...modules
    .filter((module) => module.probe.status !== "needed")
    .map(
      (module) =>
        `${module.probe.status.toUpperCase()}: ${module.id} (${module.file}) — ${module.probe.detail}. ${
          module.probe.status === "obsolete"
            ? `Cleanup candidate: ${module.obsoleteWhen}`
            : "Update or remove the compatibility workaround."
        }`,
    ),
];

if (json) {
  console.log(
    JSON.stringify(
      {
        ok: failures.length === 0,
        verified: VERIFIED_MASTRA_VERSIONS,
        installed,
        versionDrift,
        modules,
        failures,
      },
      null,
      2,
    ),
  );
} else {
  console.log("Mastra compatibility audit");
  console.log("  installed:", installed);
  for (const module of modules) {
    console.log(`  [${module.probe.status}] ${module.id}: ${module.probe.detail}`);
  }
  if (failures.length > 0) {
    console.error("\nCompatibility audit failed:");
    for (const failure of failures) console.error(`- ${failure}`);
  } else {
    console.log("\nAll compatibility workarounds are still required.");
  }
}

if (failures.length > 0) process.exit(1);
