import { randomUUID } from "node:crypto";
import type { Mastra } from "@mastra/core";
import {
  BACKGROUND_TASK_WORKFLOW_ID,
  BackgroundTaskManager,
  createBackgroundTask,
  generateBackgroundTaskSystemPrompt,
  isToolBackgroundEligible,
  resolveBackgroundConfig,
  type BackgroundPromptTool,
  type BackgroundTask,
  type BackgroundTaskEvent,
  type BackgroundTaskManagerConfig,
  type EnqueueResult,
  type TaskFilter,
  type TaskListResult,
  type TaskPayload,
  type ToolExecutor,
} from "@mastra/core/background-tasks";
import type { CoreConfig } from "@matrix-agent/core-infra";

export {
  BACKGROUND_TASK_WORKFLOW_ID,
  BackgroundTaskManager,
  createBackgroundTask,
  generateBackgroundTaskSystemPrompt,
  isToolBackgroundEligible,
  resolveBackgroundConfig,
  type BackgroundTask,
  type BackgroundTaskEvent,
  type BackgroundTaskManagerConfig,
  type TaskFilter,
  type TaskListResult,
  type ToolExecutor,
};

export interface MatrixBackgroundTasksEngineDeps {
  mastra: Mastra;
  config: CoreConfig;
}

export interface EnqueueBackgroundTaskParams {
  toolName: string;
  args: Record<string, unknown>;
  agentId?: string;
  threadId?: string;
  resourceId?: string;
  runId?: string;
  toolCallId?: string;
  timeoutMs?: number;
  maxRetries?: number;
  metadata?: Record<string, unknown>;
  executor?: ToolExecutor;
}

/**
 * Builds the `backgroundTasks` config passed into `new Mastra({ backgroundTasks })`.
 */
export function createMatrixBackgroundTasksConfig(
  config: CoreConfig,
): BackgroundTaskManagerConfig {
  return {
    enabled: true,
    globalConcurrency: config.MASTRA_BG_TASKS_GLOBAL_CONCURRENCY,
    perAgentConcurrency: config.MASTRA_BG_TASKS_PER_AGENT_CONCURRENCY,
    defaultTimeoutMs: config.MASTRA_BG_TASKS_DEFAULT_TIMEOUT_MS,
    backpressure: config.MASTRA_BG_TASKS_BACKPRESSURE,
    recoverStaleTasksOnStart: true,
  };
}

/**
 * Background Tasks Engine backed by Mastra's `@mastra/core/background-tasks`
 * (`BackgroundTaskManager`, `createBackgroundTask`, `resolveBackgroundConfig`).
 *
 * Supports:
 * - Registering static tool executors for cross-process/API dispatch
 * - Enqueuing, inspecting, listing, cancelling, resuming, and restarting tasks
 * - Streaming live `BackgroundTaskEvent` updates over SSE
 * - Generating background-task system prompt instructions for agents
 */
export class MatrixBackgroundTasksEngine {
  private readonly mastra: Mastra;
  private readonly config: CoreConfig;
  private readonly registeredExecutors = new Set<string>();
  private initialized = false;

  constructor(deps: MatrixBackgroundTasksEngineDeps) {
    this.mastra = deps.mastra;
    this.config = deps.config;

    // Register a safe built-in echo/delay diagnostic executor so smoke tests and
    // health checks can exercise the background task queue without external tools.
    this.registerExecutor("matrix.background.noop", {
      execute: async (args) => {
        const delayMs =
          typeof args.delayMs === "number" && Number.isFinite(args.delayMs)
            ? Math.max(0, Math.min(30_000, args.delayMs))
            : 0;
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
        return {
          ok: true,
          echo: args.payload ?? args,
          completedAt: new Date().toISOString(),
        };
      },
    });
  }

  /** Returns the Mastra `BackgroundTaskManager` instance (lazily attached by `new Mastra({ backgroundTasks })`). */
  getManager(): BackgroundTaskManager {
    const manager = this.mastra.backgroundTaskManager;
    if (!manager) {
      throw new Error(
        "BackgroundTaskManager is not configured on the unified Mastra instance.",
      );
    }
    return manager;
  }

  async ensureInitialized(): Promise<BackgroundTaskManager> {
    const manager = this.getManager();
    if (!this.initialized) {
      await manager.init(this.mastra.pubsub);
      this.initialized = true;
    }
    return manager;
  }

  /**
   * Registers real Matrix runtime executors (`matrix.workflow.run`,
   * `matrix.rag.ingest`, `matrix.mcp.invoke`) so background tasks can run
   * long-running workflows, RAG ingestion, and MCP tools asynchronously.
   */
  registerDefaultExecutors(deps: {
    workflowEngine?: {
      startWorkflow: (workflowId: string, inputData: Record<string, unknown>) => Promise<unknown>;
    };
    ragEngine?: {
      ingestText: (input: {
        title: string;
        content: string;
        source?: string;
        docType?: "markdown" | "text" | "json" | "html";
        force?: boolean;
      }) => Promise<unknown>;
      ingestPath: (input: {
        targetPath: string;
        recursive?: boolean;
        maxFiles?: number;
        force?: boolean;
      }) => Promise<unknown>;
    };
    mcpHub?: {
      invokeTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
    };
  }): void {
    if (deps.workflowEngine) {
      const wfEngine = deps.workflowEngine;
      this.registerExecutor("matrix.workflow.run", {
        execute: async (args) => {
          const workflowId = String(args.workflowId ?? "").trim();
          if (!workflowId) throw new Error("workflowId is required");
          const inputData =
            args.inputData && typeof args.inputData === "object"
              ? (args.inputData as Record<string, unknown>)
              : {};
          return wfEngine.startWorkflow(workflowId, inputData);
        },
      });
    }

    if (deps.ragEngine) {
      const rag = deps.ragEngine;
      this.registerExecutor("matrix.rag.ingest", {
        execute: async (args) => {
          if (typeof args.targetPath === "string" && args.targetPath.trim()) {
            return rag.ingestPath({
              targetPath: args.targetPath.trim(),
              recursive: typeof args.recursive === "boolean" ? args.recursive : true,
              ...(typeof args.maxFiles === "number" ? { maxFiles: args.maxFiles } : {}),
              ...(typeof args.force === "boolean" ? { force: args.force } : {}),
            });
          }
          const title = String(args.title ?? "Background Ingest").trim();
          const content = String(args.content ?? "");
          if (!content) throw new Error("Either targetPath or content is required");
          return rag.ingestText({
            title,
            content,
            ...(typeof args.source === "string" ? { source: args.source } : {}),
            ...(typeof args.force === "boolean" ? { force: args.force } : {}),
          });
        },
      });
    }

    if (deps.mcpHub) {
      const hub = deps.mcpHub;
      this.registerExecutor("matrix.mcp.invoke", {
        execute: async (args) => {
          const toolName = String(args.toolName ?? "").trim();
          if (!toolName) throw new Error("toolName is required");
          const toolArgs =
            args.args && typeof args.args === "object"
              ? (args.args as Record<string, unknown>)
              : {};
          return hub.invokeTool(toolName, toolArgs);
        },
      });
    }
  }

  /**
   * Registers a reusable static tool executor by tool name so API-triggered or
   * recovered background tasks can execute it.
   */
  registerExecutor(toolName: string, executor: ToolExecutor): void {
    const manager = this.mastra.backgroundTaskManager;
    if (!manager) return;
    manager.registerStaticExecutor(toolName, executor);
    this.registeredExecutors.add(toolName);
  }

  unregisterExecutor(toolName: string): void {
    const manager = this.mastra.backgroundTaskManager;
    if (!manager) return;
    manager.unregisterStaticExecutor(toolName);
    this.registeredExecutors.delete(toolName);
  }

  async enqueue(params: EnqueueBackgroundTaskParams): Promise<EnqueueResult> {
    const manager = await this.ensureInitialized();
    const payload: TaskPayload = {
      runId: params.runId ?? randomUUID(),
      toolName: params.toolName,
      toolCallId: params.toolCallId ?? `tc_${randomUUID()}`,
      args: params.args,
      agentId: params.agentId ?? "matrixChat",
      threadId: params.threadId,
      resourceId: params.resourceId,
      timeoutMs: params.timeoutMs,
      maxRetries: params.maxRetries,
      metadata: params.metadata,
    };

    const result = await manager.enqueue(
      payload,
      params.executor ? { executor: params.executor } : undefined,
    );

    return result;
  }

  async getTask(taskId: string): Promise<BackgroundTask | null> {
    const manager = await this.ensureInitialized();
    return manager.getTask(taskId);
  }

  async listTasks(filter?: TaskFilter): Promise<TaskListResult> {
    const manager = await this.ensureInitialized();
    return manager.listTasks(filter);
  }

  async cancel(taskId: string): Promise<void> {
    const manager = await this.ensureInitialized();
    await manager.cancel(taskId);
  }

  async resume(taskId: string, resumeData?: unknown): Promise<BackgroundTask> {
    const manager = await this.ensureInitialized();
    return manager.resume(taskId, resumeData);
  }

  async restart(taskId: string): Promise<BackgroundTask> {
    const manager = await this.ensureInitialized();
    return manager.restart(taskId);
  }

  async waitForNextTask(taskIds: string[], timeoutMs?: number): Promise<BackgroundTask> {
    const manager = await this.ensureInitialized();
    return manager.waitForNextTask(taskIds, { timeoutMs });
  }

  /**
   * Opens a live `ReadableStream<Record<string, unknown>>` from Mastra's
   * `BackgroundTaskManager.stream()` suitable for SSE streaming.
   */
  async streamEvents(options?: {
    agentId?: string;
    runId?: string;
    threadId?: string;
    resourceId?: string;
    taskId?: string;
    abortSignal?: AbortSignal;
    includeExisting?: boolean;
    allResources?: boolean;
  }): Promise<ReadableStream<Record<string, unknown>>> {
    const manager = await this.ensureInitialized();
    return manager.stream({
      allResources: true,
      ...options,
    });
  }

  /**
   * Generates system prompt instructions describing background-eligible tools
   * via `@mastra/core/background-tasks`'s `generateBackgroundTaskSystemPrompt()`.
   * When `tools` is omitted, synthesizes entries from registered static executors.
   */
  buildSystemPrompt(tools?: Record<string, BackgroundPromptTool>): string {
    const targetTools: Record<string, BackgroundPromptTool> =
      tools ??
      Object.fromEntries(
        Array.from(this.registeredExecutors).map((name) => [
          name,
          { id: name, background: { mode: "async" } } as unknown as BackgroundPromptTool,
        ]),
      );
    if (Object.keys(targetTools).length === 0) return "";
    return generateBackgroundTaskSystemPrompt(targetTools) ?? "";
  }

  async shutdown(): Promise<void> {
    const manager = this.mastra.backgroundTaskManager;
    if (manager && this.initialized) {
      await manager.shutdown();
      this.initialized = false;
    }
  }

  getStatus() {
    const manager = this.mastra.backgroundTaskManager;
    return {
      engine: "@mastra/core/background-tasks",
      workflowId: BACKGROUND_TASK_WORKFLOW_ID,
      initialized: this.initialized,
      ownerId: manager?.ownerId ?? null,
      registeredExecutors: Array.from(this.registeredExecutors),
      config: {
        globalConcurrency: this.config.MASTRA_BG_TASKS_GLOBAL_CONCURRENCY,
        perAgentConcurrency: this.config.MASTRA_BG_TASKS_PER_AGENT_CONCURRENCY,
        defaultTimeoutMs: this.config.MASTRA_BG_TASKS_DEFAULT_TIMEOUT_MS,
        backpressure: this.config.MASTRA_BG_TASKS_BACKPRESSURE,
      },
    };
  }
}
