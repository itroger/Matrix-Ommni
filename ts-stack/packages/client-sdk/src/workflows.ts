import type { MastraClient } from "@mastra/client-js";
import type {
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
} from "@matrix-agent/shared-types";

/**
 * Thin mapping helpers over official `@mastra/client-js` workflow calls.
 * Kept framework-agnostic so Web/CLI panels can call the official client
 * directly (`client.getMastraClient()`) without duplicating stream parsing.
 */
export async function listWorkflowSummaries(
  mastraClient: MastraClient,
  signal?: AbortSignal,
): Promise<WorkflowSummary[]> {
  signal?.throwIfAborted();
  const data = await mastraClient.listWorkflows();
  return Object.entries(data).map(([id, info]) => ({
    id,
    name: info?.name ?? id,
    description: info?.description ?? "",
    supportsSuspendResume: true,
  }));
}

async function getWorkflowRun(
  mastraClient: MastraClient,
  workflowId: string,
  runId: string,
): Promise<WorkflowRunResult> {
  let run: {
    runId?: string;
    status?: string;
    result?: unknown;
    error?: unknown;
    payload?: unknown;
    activeStepsPath?: Record<string, number[]>;
  };
  try {
    run = await mastraClient.getWorkflow(workflowId).runById(runId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { runId, workflowId, status: "failed", error: `Failed to load run: ${message}` };
  }
  return {
    runId: run.runId ?? runId,
    workflowId,
    status: run.status ?? "unknown",
    ...(run.result !== undefined ? { result: run.result as WorkflowRunResult["result"] } : {}),
    ...(run.error !== undefined
      ? { error: typeof run.error === "string" ? run.error : JSON.stringify(run.error) }
      : {}),
    ...(run.payload !== undefined
      ? { suspendPayload: run.payload as WorkflowRunResult["suspendPayload"] }
      : {}),
    ...(run.activeStepsPath
      ? { suspendedSteps: Object.keys(run.activeStepsPath).map((step) => [step]) }
      : {}),
  };
}

async function consumeWorkflowChunks(
  stream: ReadableStream<{ type: string; payload?: unknown; runId?: string }>,
  workflowId: string,
  onEvent?: (event: WorkflowStreamEventEnvelope) => void,
): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || typeof value !== "object" || !("type" in value)) continue;
      const payload =
        value.payload && typeof value.payload === "object"
          ? (value.payload as Record<string, unknown>)
          : undefined;
      onEvent?.({
        runId: value.runId ?? "",
        workflowId,
        type: value.type,
        timestamp: new Date().toISOString(),
        ...(typeof payload?.stepId === "string" ? { stepId: payload.stepId } : {}),
        ...(typeof payload?.status === "string" ? { status: payload.status } : {}),
        ...(payload !== undefined ? { payload } : {}),
      });
    }
  } finally {
    reader.releaseLock();
  }
}

async function executeWorkflowStream(
  mastraClient: MastraClient,
  workflowId: string,
  opts: {
    mode: "start" | "resume";
    runId: string;
    /** Pre-created run handle so start does not create the same run twice. */
    run?: Awaited<ReturnType<ReturnType<MastraClient["getWorkflow"]>["createRun"]>>;
    input?: Record<string, unknown>;
    stepId?: string;
    resumeData?: Record<string, unknown>;
    onEvent?: (event: WorkflowStreamEventEnvelope) => void;
    signal?: AbortSignal;
  },
): Promise<WorkflowRunResult> {
  opts.signal?.throwIfAborted();
  const run =
    opts.run ??
    (await mastraClient.getWorkflow(workflowId).createRun({ runId: opts.runId }));
  const stream =
    opts.mode === "start"
      ? await run.stream({ inputData: opts.input ?? {}, closeOnSuspend: false })
      : await run.resumeStream({
          step: opts.stepId,
          resumeData: opts.resumeData ?? {},
        });
  await consumeWorkflowChunks(
    stream as ReadableStream<{ type: string; payload?: unknown; runId?: string }>,
    workflowId,
    opts.onEvent,
  );
  opts.signal?.throwIfAborted();
  return getWorkflowRun(mastraClient, workflowId, opts.runId);
}

export async function streamWorkflowRun(
  mastraClient: MastraClient,
  workflowId: string,
  input: Record<string, unknown> = {},
  onEvent?: (event: WorkflowStreamEventEnvelope) => void,
  signal?: AbortSignal,
): Promise<WorkflowRunResult> {
  signal?.throwIfAborted();
  const workflow = mastraClient.getWorkflow(workflowId);
  const run = await workflow.createRun();
  return executeWorkflowStream(mastraClient, workflowId, {
    mode: "start",
    runId: run.runId,
    run,
    input,
    onEvent,
    signal,
  });
}

export async function resumeWorkflowRun(
  mastraClient: MastraClient,
  workflowId: string,
  runId: string,
  stepId: string,
  resumeData: Record<string, unknown>,
  onEvent?: (event: WorkflowStreamEventEnvelope) => void,
  signal?: AbortSignal,
): Promise<WorkflowRunResult> {
  return executeWorkflowStream(mastraClient, workflowId, {
    mode: "resume",
    runId,
    stepId,
    resumeData,
    onEvent,
    signal,
  });
}
