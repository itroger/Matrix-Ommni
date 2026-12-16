import type { Mastra } from "@mastra/core";
import {
  generateBackgroundTaskSystemPrompt,
  type BackgroundPromptTool,
  type BackgroundTaskManagerConfig,
} from "@mastra/core/background-tasks";
import type { CoreConfig } from "@matrix-agent/core-infra";

/**
 * Builds the `backgroundTasks` config passed into `new Mastra({ backgroundTasks })`.
 * Task enqueue/get/list/cancel/resume/restart/stream use `mastra.backgroundTaskManager` directly.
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

export interface MatrixBackgroundExecutorsDeps {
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
}

/**
 * Registers Matrix business background-task executors directly on
 * `mastra.backgroundTaskManager` and returns the list of registered tool names.
 */
export function registerMatrixBackgroundExecutors(
  mastra: Mastra,
  deps: MatrixBackgroundExecutorsDeps = {},
): string[] {
  const manager = mastra.backgroundTaskManager;
  if (!manager) return [];

  const registered: string[] = [];

  // Safe built-in diagnostic executor for smoke tests and health checks.
  manager.registerStaticExecutor("matrix.background.noop", {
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
  registered.push("matrix.background.noop");

  if (deps.workflowEngine) {
    const wfEngine = deps.workflowEngine;
    manager.registerStaticExecutor("matrix.workflow.run", {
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
    registered.push("matrix.workflow.run");
  }

  if (deps.ragEngine) {
    const rag = deps.ragEngine;
    manager.registerStaticExecutor("matrix.rag.ingest", {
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
    registered.push("matrix.rag.ingest");
  }

  if (deps.mcpHub) {
    const hub = deps.mcpHub;
    manager.registerStaticExecutor("matrix.mcp.invoke", {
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
    registered.push("matrix.mcp.invoke");
  }

  return registered;
}

/**
 * Generates system prompt instructions describing registered background-eligible
 * Matrix tools via `@mastra/core/background-tasks`.
 */
export function buildMatrixBackgroundTasksPrompt(toolNames: readonly string[]): string {
  if (toolNames.length === 0) return "";
  const targetTools: Record<string, BackgroundPromptTool> = Object.fromEntries(
    toolNames.map((name) => [
      name,
      { id: name, background: { mode: "async" } } as unknown as BackgroundPromptTool,
    ]),
  );
  return generateBackgroundTaskSystemPrompt(targetTools) ?? "";
}
