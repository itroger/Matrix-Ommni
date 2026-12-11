import type { Mastra } from "@mastra/core";
import {
  createStep as createEventedStep,
  createWorkflow as createEventedWorkflow,
  EventedExecutionEngine,
  EventedWorkflow,
  WorkflowEventProcessor,
} from "@mastra/core/workflows/evented";
import { z } from "zod";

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
}

const EventedPipelineInputSchema = z.object({
  topic: z.string().min(1),
  items: z.array(z.string()).default([]),
  /** Optional Mastra agent ID to synthesize items via LLM over PubSub; falls back to deterministic formatting when omitted. */
  agentId: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const EventedPipelineOutputSchema = z.object({
  topic: z.string(),
  itemCount: z.number(),
  summary: z.string(),
  synthesizedBy: z.string(),
  processedAt: z.string(),
  engineType: z.literal("evented"),
});

/**
 * Builds the default built-in Evented Workflow using `@mastra/core/workflows/evented`.
 * Each step is dispatched over `mastra.events` (PubSub), allowing decoupled,
 * event-driven step execution with durable workflow snapshots. When `agentId` is
 * supplied (and registered on `mastra`), the synthesis step invokes that Mastra
 * Agent to generate an intelligent briefing.
 */
export function buildDefaultEventedWorkflow() {
  const normalizeStep = createEventedStep({
    id: "evented-normalize",
    description: "Normalizes incoming topic and items for evented processing.",
    inputSchema: EventedPipelineInputSchema,
    outputSchema: z.object({
      topic: z.string(),
      normalizedItems: z.array(z.string()),
      agentId: z.string().optional(),
    }),
    execute: async ({ inputData }) => {
      const normalizedItems = inputData.items
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      return {
        topic: inputData.topic.trim(),
        normalizedItems,
        ...(inputData.agentId ? { agentId: inputData.agentId } : {}),
      };
    },
  });

  const synthesizeStep = createEventedStep({
    id: "evented-synthesize",
    description: "Produces a structured summary over the pubsub evented pipeline, optionally invoking a Mastra Agent.",
    inputSchema: z.object({
      topic: z.string(),
      normalizedItems: z.array(z.string()),
      agentId: z.string().optional(),
    }),
    outputSchema: EventedPipelineOutputSchema,
    execute: async ({ inputData, mastra }) => {
      const bullets =
        inputData.normalizedItems.length > 0
          ? inputData.normalizedItems.map((item, idx) => `${idx + 1}. ${item}`).join("\n")
          : "(no items provided)";

      if (inputData.agentId && mastra) {
        const agent =
          mastra.getAgentById(inputData.agentId) ?? mastra.getAgent(inputData.agentId);
        if (agent) {
          const prompt = `Summarize the following items for topic "${inputData.topic}" concisely:\n${bullets}`;
          const res = await agent.generate(prompt);
          if (res.text?.trim()) {
            return {
              topic: inputData.topic,
              itemCount: inputData.normalizedItems.length,
              summary: res.text.trim(),
              synthesizedBy: `agent:${inputData.agentId}`,
              processedAt: new Date().toISOString(),
              engineType: "evented" as const,
            };
          }
        }
      }

      return {
        topic: inputData.topic,
        itemCount: inputData.normalizedItems.length,
        summary: `[Evented] ${inputData.topic}\n${bullets}`,
        synthesizedBy: "deterministic",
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
 * registered on the unified `Mastra` instance (single source of truth via
 * `mastra.getWorkflow()`).
 */
export class MatrixEventedWorkflowsEngine {
  private readonly mastra: Mastra;
  private workersStarted = false;
  /** Metadata index for evented workflow IDs registered on `this.mastra`. */
  private readonly metadata = new Map<string, EventedWorkflowSummary>();

  constructor(deps: MatrixEventedWorkflowsDeps) {
    this.mastra = deps.mastra;

    const defaultWf = buildDefaultEventedWorkflow();
    this.register(defaultWf, {
      name: "Evented Task Pipeline",
      description:
        "PubSub-driven multi-step pipeline powered by @mastra/core/workflows/evented.",
      steps: ["evented-normalize", "evented-synthesize"],
    });
    // Eagerly start Mastra's evented workflow workers so native @mastra/hono
    // `/workflows/evented-task-pipeline/*` routes work out of the box.
    void this.ensureWorkersStarted().catch(() => {});
  }

  register(
    workflow: EventedWorkflow<any, any, any, any, any, any, any, any>,
    meta: { name: string; description: string; steps?: string[] },
  ): void {
    const id = workflow.id;
    // Register onto the unified Mastra runtime so Studio, Schedules, and PubSub
    // EventProcessor all share the single authoritative instance.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    this.mastra.addWorkflow(workflow as any, id);
    this.metadata.set(id, {
      id,
      name: meta.name,
      description: meta.description,
      engineType: "evented",
      steps: meta.steps ?? Object.keys(workflow.steps ?? {}),
    });
  }

  listWorkflows(): EventedWorkflowSummary[] {
    return Array.from(this.metadata.values());
  }

  getWorkflow(id: string) {
    if (!this.metadata.has(id)) return null;
    try {
      return this.mastra.getWorkflow(id) as unknown as EventedWorkflow<
        any,
        any,
        any,
        any,
        any,
        any,
        any,
        any
      >;
    } catch {
      return null;
    }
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
    const workflow = this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Unknown evented workflow: ${workflowId}`);
    }
    await this.ensureWorkersStarted();
    const run = await workflow.createRun({
      runId: options?.runId,
      resourceId: options?.resourceId,
    });
    const outcome = await run.start({ inputData });
    return {
      runId: run.runId,
      workflowId,
      engineType: "evented" as const,
      ...outcome,
    };
  }

  /**
   * Streams an evented workflow run via `run.stream()` over the Mastra PubSub bus.
   */
  async stream(
    workflowId: string,
    inputData: Record<string, unknown>,
    options?: { runId?: string; resourceId?: string },
  ) {
    const workflow = this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Unknown evented workflow: ${workflowId}`);
    }
    await this.ensureWorkersStarted();
    const run = await workflow.createRun({
      runId: options?.runId,
      resourceId: options?.resourceId,
    });
    const output = run.stream({ inputData });
    return {
      runId: run.runId,
      workflowId,
      engineType: "evented" as const,
      stream: output.fullStream,
      result: output.result,
    };
  }

  /**
   * Resumes a suspended evented workflow run via `run.resume()`.
   */
  async resume(
    workflowId: string,
    runId: string,
    options: { step?: string | string[]; resumeData?: Record<string, unknown> },
  ) {
    const workflow = this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Unknown evented workflow: ${workflowId}`);
    }
    await this.ensureWorkersStarted();
    const run = await workflow.createRun({ runId });
    const outcome = await run.resume({
      ...(options.step ? { step: options.step } : {}),
      resumeData: options.resumeData ?? {},
    });
    return {
      runId: run.runId,
      workflowId,
      engineType: "evented" as const,
      ...outcome,
    };
  }

  /**
   * Cancels an active evented workflow run via `run.cancel()`.
   */
  async cancel(workflowId: string, runId: string): Promise<{ canceled: true; runId: string }> {
    const workflow = this.getWorkflow(workflowId);
    if (!workflow) {
      throw new Error(`Unknown evented workflow: ${workflowId}`);
    }
    await this.ensureWorkersStarted();
    const run = await workflow.createRun({ runId });
    await run.cancel();
    return { canceled: true, runId };
  }

  getStatus() {
    return {
      engine: "@mastra/core/workflows/evented",
      workersStarted: this.workersStarted,
      pubsub: this.mastra.pubsub.constructor?.name ?? "EventEmitterPubSub",
      workflows: this.listWorkflows(),
    };
  }
}
