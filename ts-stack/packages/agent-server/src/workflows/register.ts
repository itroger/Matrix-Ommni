import { Agent } from "@mastra/core/agent";
import type { ResolvedModel } from "@matrix-agent/core-infra";
import { createTypedRequestContext } from "../mastra/context/turn-context.ts";
import { createContextCollectorSubWorkflow } from "./context-collector.ts";
import { createDailyBriefingWorkflow } from "./daily-briefing.ts";
import { createIterativeResearchWorkflow } from "./iterative-research.ts";
import { createMemoryArchiveSubWorkflow } from "./memory-archive.ts";
import {
  persistWorkflowOutputToMemory,
  resolveWorkflowWorkspace,
  type WorkflowDeps,
  type WorkflowRuntimeHelpers,
} from "./shared.ts";
import { createWorkspaceAuditWorkflow } from "./workspace-audit.ts";

/**
 * Registers the native Mastra Agent used by workflow steps, the reusable
 * sub-workflows, and the three Matrix business workflows on the unified
 * `Mastra` instance.
 */
export function registerMatrixWorkflows(deps: WorkflowDeps): void {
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
  // Public registration API instead of the internal `__registerMastra()` hook.
  deps.mastra.addAgent(workflowStepAgent, "matrixWorkflowStep");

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

  deps.mastra.addWorkflow(contextCollectorSubWorkflow, "context-collector");
  deps.mastra.addWorkflow(memoryArchiveSubWorkflow, "memory-archive");
  deps.mastra.addWorkflow(
    createDailyBriefingWorkflow(runtime, contextCollectorSubWorkflow, memoryArchiveSubWorkflow),
    "daily-briefing",
  );
  deps.mastra.addWorkflow(
    createWorkspaceAuditWorkflow(runtime, memoryArchiveSubWorkflow),
    "workspace-audit",
  );
  deps.mastra.addWorkflow(
    createIterativeResearchWorkflow(runtime, memoryArchiveSubWorkflow),
    "iterative-research",
  );
}
