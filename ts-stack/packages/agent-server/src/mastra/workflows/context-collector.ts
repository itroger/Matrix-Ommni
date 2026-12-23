import { createStep, createWorkflow } from "@mastra/core/workflows/evented";
import { DEFAULT_MODEL_TIER } from "@matrix-agent/shared-types";
import { z } from "zod";
import { DEFAULT_WORKING_MEMORY_THREAD_ID } from "../memory/memory-types.ts";
import type { WorkflowRuntimeHelpers } from "./shared.ts";

/**
 * Reusable Sub-Workflow 1: Context Collector (`.parallel` + `.map`).
 */
export function createContextCollectorSubWorkflow(runtime: WorkflowRuntimeHelpers) {
  const collectorInputSchema = z.object({
    modelTier: z.enum(["local", "cloud-fast"]).default(DEFAULT_MODEL_TIER),
    workspacePath: z.string().optional(),
    maxIterations: z.number().int().min(1).max(4).optional(),
  });

  const collectorOutputSchema = z.object({
    modelTier: z.string(),
    workspacePath: z.string(),
    maxIterations: z.number().int(),
    calendarSummary: z.string(),
    notesSummary: z.string(),
    workingMemory: z.string(),
    gitSummary: z.string(),
  });

  const fetchCalendarStep = createStep({
    id: "collect-calendar",
    description: "Fetch today's macOS Calendar events",
    inputSchema: collectorInputSchema,
    outputSchema: z.object({ calendarSummary: z.string() }),
    execute: async () => {
      const res = await runtime.deps.mcpHub
        .invokeTool("apple.calendar.today", {})
        .catch((e) => ({ error: String(e) }));
      return { calendarSummary: JSON.stringify(res).slice(0, 2000) };
    },
  });

  const fetchNotesStep = createStep({
    id: "collect-notes",
    description: "Fetch recent Apple Notes",
    inputSchema: collectorInputSchema,
    outputSchema: z.object({ notesSummary: z.string() }),
    execute: async () => {
      const res = await runtime.deps.mcpHub
        .invokeTool("apple.notes.list", { limit: 6 })
        .catch((e) => ({ error: String(e) }));
      return { notesSummary: JSON.stringify(res).slice(0, 2000) };
    },
  });

  const fetchWorkingMemoryStep = createStep({
    id: "collect-working-memory",
    description: "Fetch user Working Memory profile",
    inputSchema: collectorInputSchema,
    outputSchema: z.object({ workingMemory: z.string() }),
    execute: async () => {
      const memoryEngine = runtime.deps.memoryEngine;
      const wm = memoryEngine
        ? await memoryEngine.memory
            .getWorkingMemory({
              threadId: DEFAULT_WORKING_MEMORY_THREAD_ID,
              resourceId: memoryEngine.resourceId,
            })
            .then((value) => value ?? "")
            .catch(() => "")
        : "";
      return { workingMemory: wm.slice(0, 2000) };
    },
  });

  const fetchGitStatusStep = createStep({
    id: "collect-git-status",
    description: "Fetch workspace Git status",
    inputSchema: collectorInputSchema,
    outputSchema: z.object({ workspacePath: z.string(), gitSummary: z.string() }),
    execute: async ({ inputData }) => {
      const ws = runtime.resolveWorkspace(inputData.workspacePath);
      const res = await runtime.deps.mcpHub
        .invokeTool("git.status", { workspacePath: ws })
        .catch((e) => ({ error: String(e) }));
      return { workspacePath: ws, gitSummary: JSON.stringify(res).slice(0, 1500) };
    },
  });

  return createWorkflow({
    id: "context-collector",
    description: "Parallel context collector sub-workflow (Calendar, Notes, Working Memory, Git)",
    inputSchema: collectorInputSchema,
    outputSchema: collectorOutputSchema,
  })
    .parallel([fetchCalendarStep, fetchNotesStep, fetchWorkingMemoryStep, fetchGitStatusStep])
    .map(async ({ inputData, getInitData }) => {
      const init = getInitData<z.infer<typeof collectorInputSchema>>();
      return {
        modelTier: init?.modelTier ?? DEFAULT_MODEL_TIER,
        workspacePath: inputData["collect-git-status"].workspacePath,
        maxIterations: init?.maxIterations ?? 2,
        calendarSummary: inputData["collect-calendar"].calendarSummary,
        notesSummary: inputData["collect-notes"].notesSummary,
        workingMemory: inputData["collect-working-memory"].workingMemory,
        gitSummary: inputData["collect-git-status"].gitSummary,
      };
    })
    .commit();
}

export type ContextCollectorSubWorkflow = ReturnType<typeof createContextCollectorSubWorkflow>;
