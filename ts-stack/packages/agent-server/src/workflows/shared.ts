import type { Mastra } from "@mastra/core";
import type {
  CoreConfig,
  MatrixPostgresStore,
  ModelRouter,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import {
  getAllowedWorkspaceRoots,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import { z } from "zod";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";

export interface WorkflowDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  /** Shared unified Mastra runtime owned by `createMatrixRuntime()`. */
  mastra: Mastra;
}

export interface WorkflowRunOutcome {
  runId: string;
  workflowId: string;
  status: string;
  result?: unknown;
  suspendedSteps?: string[][];
  suspendPayload?: Record<string, unknown>;
  error?: string;
}

export interface WorkflowRuntimeHelpers {
  deps: WorkflowDeps;
  resolveWorkspace: (rawPath: string | undefined) => string;
  generateText: (
    resolved: ResolvedModel,
    prompt: string,
    maxOutputTokens: number,
  ) => Promise<string>;
  persistToMemory: (input: {
    title: string;
    markdown: string;
    sourceMode: "chat" | "code";
    kind: "summary" | "code_context";
    workflowTag: string;
    metadata?: Record<string, unknown>;
  }) => Promise<boolean>;
}

export const ArchiveInputSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  saveToNotes: z.boolean().default(false),
  saveToMemory: z.boolean().default(true),
  sourceMode: z.enum(["chat", "code"]).default("chat"),
  kind: z.enum(["summary", "code_context"]).default("summary"),
  workflowTag: z.string().default("workflow"),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
export type ArchiveInput = z.infer<typeof ArchiveInputSchema>;

export const ArchiveOutputSchema = z.object({
  savedToNotes: z.boolean(),
  savedToMemory: z.boolean(),
  title: z.string(),
  markdown: z.string(),
});

/**
 * Resolves a workflow `workspacePath` against `OMNI_WORKSPACE_ROOTS`.
 * Workflows read directory listings / READMEs / git state, so an unvalidated
 * path would bypass the same boundary enforced by workspace browsing and RAG.
 */
export function resolveWorkflowWorkspace(config: CoreConfig, rawPath: string | undefined): string {
  const allowedRoots = getAllowedWorkspaceRoots(config);
  const resolved = resolveWorkspacePathInsideRoots(
    allowedRoots,
    (rawPath ?? "").trim() || config.OPENCODE_DEFAULT_WORKSPACE,
  );
  if (resolved) return resolved;
  if (!rawPath?.trim()) return allowedRoots[0]!;
  throw new Error(`Workspace path is outside allowed workspace roots: ${rawPath}`);
}

export async function persistWorkflowOutputToMemory(
  memoryEngine: MatrixMemoryEngine | undefined,
  input: {
    title: string;
    markdown: string;
    sourceMode: "chat" | "code";
    kind: "summary" | "code_context";
    workflowTag: string;
    metadata?: Record<string, unknown>;
  },
): Promise<boolean> {
  if (!memoryEngine) return false;
  const content = `${input.title}\n${input.markdown.slice(0, 1200)}`;
  const metadata = { workflow: input.workflowTag, ...(input.metadata ?? {}) };
  return memoryEngine
    .saveContextNote({
      sourceMode: input.sourceMode,
      kind: input.kind,
      content,
      importance: 0.75,
      metadata,
    })
    .then(() => true)
    .catch(() => false);
}

export async function startMastraWorkflow(
  mastra: Mastra,
  workflowId: string,
  inputData: Record<string, unknown>,
): Promise<WorkflowRunOutcome> {
  const run = await mastra.getWorkflow(workflowId).createRun();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const output = await run.start({ inputData: inputData as any });
  return extractWorkflowRunOutcome(workflowId, run.runId, output);
}

export async function resumeMastraWorkflow(
  mastra: Mastra,
  workflowId: string,
  runId: string,
  stepId: string,
  resumeData: Record<string, unknown>,
): Promise<WorkflowRunOutcome> {
  const run = await mastra.getWorkflow(workflowId).createRun({ runId });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const output = await run.resume({ step: stepId, resumeData: resumeData as any });
  return extractWorkflowRunOutcome(workflowId, runId, output);
}

export function extractWorkflowRunOutcome(
  workflowId: string,
  runId: string,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  output: any,
): WorkflowRunOutcome {
  const suspendedSteps: string[][] | undefined = Array.isArray(output?.suspended)
    ? output.suspended
    : undefined;
  const suspendedStepId = Array.isArray(suspendedSteps?.[0]) ? suspendedSteps[0][0] : undefined;
  const suspendPayload = suspendedStepId
    ? (output?.steps?.[suspendedStepId]?.suspendPayload as Record<string, unknown> | undefined)
    : undefined;

  const status = String(output?.status ?? "unknown");
  const error =
    status === "failed"
      ? output?.error instanceof Error
        ? output.error.message
        : typeof output?.error === "string"
          ? output.error
          : undefined
      : undefined;

  return {
    runId,
    workflowId,
    status,
    result: output?.result,
    suspendedSteps,
    suspendPayload,
    error,
  };
}
