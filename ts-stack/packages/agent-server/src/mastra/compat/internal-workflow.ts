import type { Mastra } from "@mastra/core";
import { scoreTracesWorkflow } from "@mastra/core/evals/scoreTraces";

/**
 * Registers Mastra internal workflows that have no public registry API in the
 * installed version.
 *
 * Verified against `@mastra/core@1.89.0`: `scoreTraces({ scorerId, targets, mastra })`
 * resolves its batch workflow exclusively through `__getInternalWorkflow()`, and
 * Studio's trace-scoring UI expects `__batch-scoring-traces` to be present.
 * `__registerInternalWorkflow()` is therefore the only supported integration
 * point. Re-audit on Mastra upgrades (AGENTS.md Rule 16).
 */
export function registerMatrixInternalWorkflows(mastra: Mastra): void {
  if (!mastra.__hasInternalWorkflow(scoreTracesWorkflow.id)) {
    mastra.__registerInternalWorkflow(scoreTracesWorkflow);
  }
}
