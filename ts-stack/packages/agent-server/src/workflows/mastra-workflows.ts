import type { Mastra } from "@mastra/core";
import { createContextCollectorSubWorkflow } from "./context-collector.ts";
import { createDailyBriefingWorkflow } from "./daily-briefing.ts";
import { createIterativeResearchWorkflow } from "./iterative-research.ts";
import { createMemoryArchiveSubWorkflow } from "./memory-archive.ts";
import { registerMatrixWorkflows } from "./register.ts";
import {
  resumeMastraWorkflow,
  startMastraWorkflow,
  type WorkflowDeps,
  type WorkflowRunOutcome,
} from "./shared.ts";
import { createWorkspaceAuditWorkflow } from "./workspace-audit.ts";

export {
  createContextCollectorSubWorkflow,
  createDailyBriefingWorkflow,
  createIterativeResearchWorkflow,
  createMemoryArchiveSubWorkflow,
  createWorkspaceAuditWorkflow,
  type WorkflowDeps,
  type WorkflowRunOutcome,
};

/**
 * Thin Matrix facade over native Mastra workflows.
 *
 * Registration, persistence, listing, streaming, and resuming are owned by
 * Mastra (`mastra.addWorkflow`, `getWorkflow().createRun()`, `@mastra/hono`
 * `/api/mastra/workflows/*`). This class only registers Matrix's business
 * workflows once and returns the summarized Matrix tool/background-task outcome.
 */
export class MatrixWorkflowEngine {
  private readonly mastra: Mastra;

  constructor(deps: WorkflowDeps) {
    this.mastra = deps.mastra;
    registerMatrixWorkflows(deps);
  }

  startWorkflow(
    workflowId: string,
    inputData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    return startMastraWorkflow(this.mastra, workflowId, inputData);
  }

  resumeWorkflow(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    return resumeMastraWorkflow(this.mastra, workflowId, runId, stepId, resumeData);
  }
}
