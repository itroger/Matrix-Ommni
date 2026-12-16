import { loadCoreConfig } from "@matrix-agent/core-infra";
import { createMatrixRuntime } from "../runtime.ts";

/**
 * Canonical Mastra CLI & `@mastra/deployer-*` entry point (`src/mastra/index.ts`).
 *
 * Used by:
 * - `mastra dev --dir src/mastra` (standalone Mastra dev server + Studio)
 * - `mastra build --dir src/mastra` (builds bundle via configured `MASTRA_DEPLOYER`:
 *   `VercelDeployer` / `CloudflareDeployer` / `NetlifyDeployer` or standalone output)
 *
 * Shares the exact same dependency graph and unified `Mastra` instance builder
 * as the self-built Matrix Agent Hono server (`src/app.ts`) through
 * `createMatrixRuntime()`, so neither entry point duplicates initialization.
 */
const runtime = createMatrixRuntime(loadCoreConfig());

export const mastra = runtime.mastra;
