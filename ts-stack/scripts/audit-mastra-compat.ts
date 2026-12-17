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
  evaluateMastraCompatAudit,
  probeMastraCompat,
  type MastraCompatPackage,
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

const probes = await probeMastraCompat();
const audit = evaluateMastraCompatAudit({ installed, probes });

if (json) {
  console.log(
    JSON.stringify(
      {
        ok: audit.ok,
        verified: VERIFIED_MASTRA_VERSIONS,
        installed,
        versionDrift: audit.versionDrift,
        modules: audit.modules,
        failures: audit.failures,
      },
      null,
      2,
    ),
  );
} else {
  console.log("Mastra compatibility audit");
  console.log("  installed:", installed);
  for (const module of audit.modules) {
    console.log(`  [${module.probe.status}] ${module.id}: ${module.probe.detail}`);
  }
  if (audit.failures.length > 0) {
    console.error("\nCompatibility audit failed:");
    for (const failure of audit.failures) console.error(`- ${failure}`);
  } else {
    console.log("\nAll compatibility workarounds are still required.");
  }
}

if (!audit.ok) process.exit(1);
