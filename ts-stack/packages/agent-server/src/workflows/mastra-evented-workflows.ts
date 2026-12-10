import type { Mastra } from "@mastra/core";
import {
  createStep as createEventedStep,
  createWorkflow as createEventedWorkflow,
  EventedExecutionEngine,
  EventedWorkflow,
  WorkflowEventProcessor,
} from "@mastra/core/workflows/evented";
import { z } from "zod";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export {
  createEventedStep,
  createEventedWorkflow,
  EventedExecutionEngine,
  EventedWorkflow,
  WorkflowEventProcessor,
};

export interface EventedWorkflowSummary {
  id: string;
  name: string;
  description: string;
  engineType: "evented";
  steps: string[];
}

export interface MatrixEventedWorkflowsDeps {
  mastra: Mastra;
  telemetry?: MatrixTelemetry;
}

const EventedPipelineInputSchema = z.object({
  topic: z.string().min(1),
  items: z.array(z.string()).default([]),
  metadata: z.record(z.unknown()).optional(),
});

const EventedPipelineOutputSchema = z.object({
  topic: z.string(),
  itemCount: z.number(),
  summary: z.string(),
  processedAt: z.string(),
  engineType: z.literal("evented"),
});

/**
 * Builds the default built-in Evented Workflow using `@mastra/core/workflows/evented`.
 * Each step is dispatched over `mastra.events` (PubSub), allowing decoupled,
 * event-driven step execution with durable workflow snapshots.
 */
export function buildDefaultEventedWorkflow() {
  const normalizeStep = createEventedStep({
    id: "evented-normalize",
    description: "Normalizes incoming topic and items for evented processing.",
    inputSchema: EventedPipelineInputSchema,
    outputSchema: z.object({
      topic: z.string(),
      normalizedItems: z.array(z.string()),
    }),
    execute: async ({ inputData }) => {
      const normalizedItems = inputData.items
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return {
        topic: inputData.topic.trim(),
        normalizedItems,
      };
    },
  });

  const synthesizeStep = createEventedStep({
    id: "evented-synthesize",
    description: "Produces a structured summary over the pubsub evented pipeline.",
    inputSchema: z.object({
      topic: z.string(),
      normalizedItems: z.array(z.string()),
    }),
    outputSchema: EventedPipelineOutputSchema,
    execute: async ({ inputData }) => {
      const bullets =
        inputData.normalizedItems.length > 0
          ? inputData.normalizedItems.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
          : "(no items provided)";
      return {
        topic: inputData.topic,
        itemCount: inputData.normalizedItems.length,
        summary: `[Evented] ${inputData.topic}\n${bullets}`,
        processedAt: new Date().toISOString(),
        engineType: "evented" as const,
      };
    },
  });

  return createEventedWorkflow({
    id: "evented-task-pipeline",
    description:
      "PubSub-driven evented workflow (@mastra/core/workflows/evented) executing steps asynchronously via Mastra events.",
    inputSchema: EventedPipelineInputSchema,
    outputSchema: EventedPipelineOutputSchema,
  })
    .then(normalizeStep)
    .then(synthesizeStep)
    .commit();
}

/**
 * Evented Workflows Engine managing `@mastra/core/workflows/evented` workflows
 * registered on the unified `Mastra` instance.
 */
export class MatrixEventedWorkflowsEngine {
  private readonly mastra: Mastra;
  private readonly telemetry?: MatrixTelemetry;
  private workersStarted = false;
  private readonly workflows = new Map<
    string,
    {
      summary: EventedWorkflowSummary;
      workflow: EventedWorkflow<any, any, any, any, any, any, any, any>;
    }
  >();

  constructor(deps: MatrixEventedWorkflowsDeps) {
    this.mastra = deps.mastra;
    this.telemetry = deps.telemetry;

    const defaultWf = buildDefaultEventedWorkflow();
    this.register(defaultWf, {
      name: "Evented Task Pipeline",
      description:
        "PubSub-driven multi-step pipeline powered by @mastra/core/workflows/evented.",
      steps: ["evented-normalize", "evented-synthesize"],
    });
  }

  register(
    workflow: EventedWorkflow<any, any, any, any, any, any, any, any>,
    meta: { name: string; description: string; steps?: string[] },
  ): void {
    const id = workflow.id;
    // Register onto the unified Mastra runtime so Studio, Schedules, and PubSub
    // EventProcessor all see it automatically.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.mastra.addWorkflow(workflow as any, id);
    this.workflows.set(id, {
      summary: {
        id,
        name: meta.name,
        description: meta.description,
        engineType: "evented",
        steps: meta.steps ?? Object.keys(workflow.steps ?? {}),
      },
      workflow,
    });
  }

  listWorkflows(): EventedWorkflowSummary[] {
    return Array.from(this.workflows.values()).map((entry) => entry.summary);
  }

  getWorkflow(id: string) {
    return this.workflows.get(id)?.workflow ?? null;
  }

  /**
   * Ensures Mastra's push-mode `WorkflowEventProcessor` is subscribed to
   * `mastra.pubsub` before starting an evented workflow run.
   */
  async ensureWorkersStarted(): Promise<void> {
    if (this.workersStarted) return;
    await this.mastra.startWorkers();
    this.workersStarted = true;
  }

  /**
   * Starts an evented workflow run and awaits its completion over the Mastra PubSub bus.
   */
  async start(
    workflowId: string,
    inputData: Record<string, unknown>,
    options?: { runId?: string; resourceId?: string },
  ) {
    const entry = this.workflows.get(workflowId);
    if (!entry) {
      throw new Error(`Unknown evented workflow: ${workflowId}`);
    }
    await this.ensureWorkersStarted();
    const run = await entry.workflow.createRun({
      runId: options?.runId,
      resourceId: options?.resourceId,
    });
    const outcome = await run.start({ inputData });
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.workflows.evented.start",
        {
          workflowId,
          runId: run.runId,
          status: outcome.status,
        },
        async () => {},
      );
    }
    return {
      runId: run.runId,
      workflowId,
      engineType: "evented" as const,
      ...outcome,
    };
  }

  getStatus() {
    return {
      engine: "@mastra/core/workflows/evented",
      pubsub: this.mastra.pubsub.constructor?.name ?? "EventEmitterPubSub",
      workflows: this.listWorkflows(),
    };
  }
}
