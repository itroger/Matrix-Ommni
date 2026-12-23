import type { Mastra } from "@mastra/core";
import { scoreTracesWorkflow } from "@mastra/core/evals/scoreTraces";

/**
 * Registers Mastra internal workflows that have no public registry API in the
 * installed version.
 *
 * Maintenance note (verified against `@mastra/core@1.91.0`):
 * - Native gap: `scoreTraces({ scorerId, targets, mastra })` resolves
 *   `__batch-scoring-traces` exclusively through `__getInternalWorkflow()`;
 *   the package exports the workflow subpath but exposes no public internal
 *   workflow registry API, and Mastra does not auto-register it.
 * - Matrix scenario: Studio/observability trace scoring relies on that
 *   internal workflow being registered on the unified runtime.
 * - Delete when Mastra registers the batch workflow itself or exposes a public
 *   registration/query API.
 * - Regression tests: tests/mastra-upgrade-compat.test.ts,
 *   tests/mastra-observability.test.ts.
 */
export function registerMatrixInternalWorkflows(mastra: Mastra): void {
  if (!mastra.__hasInternalWorkflow(scoreTracesWorkflow.id)) {
    mastra.__registerInternalWorkflow(scoreTracesWorkflow);
  }
}
