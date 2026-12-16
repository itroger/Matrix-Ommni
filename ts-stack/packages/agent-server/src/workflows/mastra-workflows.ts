import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { InMemoryStore } from "@mastra/core/storage";
import type { AnyWorkflow } from "@mastra/core/workflows";
import type { ResolvedModel } from "@matrix-agent/core-infra";
import { createTypedRequestContext } from "../mastra/context/turn-context.ts";
import { createMatrixMastraStorage } from "../memory/mastra-memory.ts";
import { createContextCollectorSubWorkflow } from "./context-collector.ts";
import { createDailyBriefingWorkflow } from "./daily-briefing.ts";
import { createIterativeResearchWorkflow } from "./iterative-research.ts";
import { createMemoryArchiveSubWorkflow } from "./memory-archive.ts";
import {
  extractWorkflowRunOutcome,
  persistWorkflowOutputToMemory,
  resolveWorkflowWorkspace,
  type WorkflowDeps,
  type WorkflowRunOutcome,
  type WorkflowRuntimeHelpers,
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
 * Registers Matrix business workflows (`daily-briefing`, `workspace-audit`,
 * `iterative-research`) and reusable sub-workflows (`context-collector`,
 * `memory-archive`) directly on the unified `Mastra` instance.
 *
 * Listing, streaming, watching, and run persistence are handled natively by
 * Mastra (`mastra.getWorkflow()`, `run.stream()`, `run.resumeStream()`,
 * `workflow.listWorkflowRuns()`, and `@mastra/hono` `/api/mastra/workflows/*`).
 */
export class MatrixWorkflowEngine {
  private readonly mastra: Mastra;

  constructor(deps: WorkflowDeps) {
    if (deps.mastra) {
      this.mastra = deps.mastra;
    } else {
      const storage =
        deps.storage ??
        deps.memoryEngine?.getStorage() ??
        (deps.config.DATABASE_URL
          ? createMatrixMastraStorage(deps.config)
          : new InMemoryStore({ id: "matrix-workflow-storage" }));
      this.mastra = new Mastra({ storage });
    }

    // Native Mastra Agent used by workflow steps so LLM calls inherit Mastra
    // telemetry, tracing, and RequestContext instead of calling raw generateText().
    const workflowStepAgent = new Agent({
      id: "matrix-workflow-step-agent",
      name: "Matrix Workflow Step Agent",
      instructions: "You are a concise, structured workflow synthesis assistant.",
      model: ({ requestContext }) => {
        const ctxModel = requestContext?.get("resolvedModel") as ResolvedModel | undefined;
        return (ctxModel ?? deps.modelRouter.resolve("local", "chat")).model as any;
      },
    });
    workflowStepAgent.__registerMastra(this.mastra);

    const runtime: WorkflowRuntimeHelpers = {
      deps,
      resolveWorkspace: (rawPath) => resolveWorkflowWorkspace(deps.config, rawPath),
      generateText: async (resolved, prompt, maxOutputTokens) => {
        const requestContext = createTypedRequestContext({ resolvedModel: resolved });
        const res = await workflowStepAgent.generate(prompt, {
          requestContext,
          modelSettings: { maxOutputTokens },
        });
        return (res.text ?? "").trim();
      },
      persistToMemory: (input) => persistWorkflowOutputToMemory(deps.memoryEngine, input),
    };

    const contextCollectorSubWorkflow = createContextCollectorSubWorkflow(runtime);
    const memoryArchiveSubWorkflow = createMemoryArchiveSubWorkflow(runtime);

    this.mastra.addWorkflow(contextCollectorSubWorkflow, "context-collector");
    this.mastra.addWorkflow(memoryArchiveSubWorkflow, "memory-archive");
    this.mastra.addWorkflow(
      createDailyBriefingWorkflow(runtime, contextCollectorSubWorkflow, memoryArchiveSubWorkflow),
      "daily-briefing",
    );
    this.mastra.addWorkflow(
      createWorkspaceAuditWorkflow(runtime, memoryArchiveSubWorkflow),
      "workspace-audit",
    );
    this.mastra.addWorkflow(
      createIterativeResearchWorkflow(runtime, memoryArchiveSubWorkflow),
      "iterative-research",
    );
  }

  getMastra(): Mastra {
    return this.mastra;
  }

  getWorkflow(workflowId: string): AnyWorkflow {
    return this.mastra.getWorkflow(workflowId);
  }

  async startWorkflow(
    workflowId: string,
    inputData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    const wf = this.mastra.getWorkflow(workflowId);
    const run = await wf.createRun();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const output = await run.start({ inputData: inputData as any });
    return extractWorkflowRunOutcome(workflowId, run.runId, output);
  }

  async resumeWorkflow(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    const wf = this.mastra.getWorkflow(workflowId);
    const run = await wf.createRun({ runId });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const output = await run.resume({ step: stepId, resumeData: resumeData as any });
    return extractWorkflowRunOutcome(workflowId, runId, output);
  }
}
