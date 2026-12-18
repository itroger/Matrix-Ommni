import type { GetWorkflowResponse, MastraClient } from "@mastra/client-js";
import type {
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
} from "@matrix-agent/shared-types";

type WorkflowRunHandle = Awaited<ReturnType<ReturnType<MastraClient["getWorkflow"]>["createRun"]>>;

interface WorkflowStepInfo {
  suspendSchema?: string;
  resumeSchema?: string;
}

interface WorkflowRunStepState {
  status?: string;
  suspendPayload?: unknown;
}

interface WorkflowRunResponse {
  runId?: string;
  status?: string;
  result?: unknown;
  error?: unknown;
  steps?: Record<string, WorkflowRunStepState | WorkflowRunStepState[]>;
  suspendedPaths?: Record<string, number[]>;
  activeStepsPath?: Record<string, number[]>;
}

function abortError(signal?: AbortSignal): unknown {
  if (signal?.reason !== undefined) return signal.reason;
  return typeof DOMException !== "undefined"
    ? new DOMException("Aborted", "AbortError")
    : Object.assign(new Error("Aborted"), { name: "AbortError" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", handleAbort);
    const handleAbort = () => {
      cleanup();
      onAbort?.();
      reject(abortError(signal));
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Best-effort official run cancellation, triggered when an AbortSignal fires
 * during streaming. The local abort must reject immediately, so this never
 * blocks the caller on the cancel request.
 */
function cancelRunBestEffort(run: WorkflowRunHandle): void {
  if (typeof run.cancel !== "function") return;
  try {
    void Promise.resolve(run.cancel()).catch(() => {});
  } catch {
    // Cancellation is best-effort once the caller has already aborted.
  }
}

function supportsSuspendResume(info: GetWorkflowResponse | undefined): boolean {
  if (!info) return false;
  const steps: Record<string, WorkflowStepInfo | undefined> = {
    ...(info.steps as Record<string, WorkflowStepInfo | undefined> | undefined),
    ...(info.allSteps as Record<string, WorkflowStepInfo | undefined> | undefined),
  };
  return Object.values(steps).some((step) => Boolean(step?.suspendSchema || step?.resumeSchema));
}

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
  signal?.throwIfAborted();
  return Object.entries(data).map(([id, info]) => ({
    id,
    name: info?.name ?? id,
    description: info?.description ?? "",
    supportsSuspendResume: supportsSuspendResume(info),
  }));
}

function stepStates(run: WorkflowRunResponse): Array<[string, WorkflowRunStepState]> {
  const states: Array<[string, WorkflowRunStepState]> = [];
  for (const [stepId, value] of Object.entries(run.steps ?? {})) {
    const entries = Array.isArray(value) ? value : [value];
    for (const entry of entries) {
      if (isRecord(entry)) states.push([stepId, entry as WorkflowRunStepState]);
    }
  }
  return states;
}

function formatWorkflowError(error: unknown): string {
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error.message === "string") return error.message;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

async function getWorkflowRun(
  mastraClient: MastraClient,
  workflowId: string,
  runId: string,
): Promise<WorkflowRunResult> {
  const run = (await mastraClient.getWorkflow(workflowId).runById(runId)) as WorkflowRunResponse;
  if (!run.status) {
    throw new Error(`Workflow run ${runId} did not return a status`);
  }
  const suspendedStates =
    run.status === "suspended"
      ? stepStates(run).filter(([, state]) => state.status === "suspended")
      : [];
  const suspendedStepIds =
    run.status === "suspended" && run.suspendedPaths && Object.keys(run.suspendedPaths).length > 0
      ? Object.keys(run.suspendedPaths)
      : suspendedStates.map(([stepId]) => stepId);
  const suspendPayload =
    run.status === "suspended"
      ? suspendedStates.find(([, state]) => isRecord(state.suspendPayload))?.[1].suspendPayload
      : undefined;

  return {
    runId: run.runId ?? runId,
    workflowId,
    status: run.status,
    ...(run.result !== undefined ? { result: run.result as WorkflowRunResult["result"] } : {}),
    ...(run.error !== undefined ? { error: formatWorkflowError(run.error) } : {}),
    ...(suspendPayload !== undefined
      ? { suspendPayload: suspendPayload as WorkflowRunResult["suspendPayload"] }
      : {}),
    ...(suspendedStepIds.length > 0
      ? { suspendedSteps: suspendedStepIds.map((stepId) => [stepId]) }
      : {}),
  };
}

async function consumeWorkflowChunks(
  stream: ReadableStream<{ type: string; payload?: unknown; runId?: string }>,
  workflowId: string,
  onEvent?: (event: WorkflowStreamEventEnvelope) => void,
  signal?: AbortSignal,
  onCancel?: () => void,
): Promise<void> {
  const reader = stream.getReader();
  let aborted = false;
  const cancelReader = () => {
    if (aborted) return;
    aborted = true;
    onCancel?.();
    void reader.cancel(signal?.reason).catch(() => {});
  };
  try {
    while (true) {
      const { done, value } = await raceWithAbort(reader.read(), signal, cancelReader);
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
    if (aborted) void reader.cancel(signal?.reason).catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // A pending read may still hold the lock briefly after abort.
    }
  }
}

async function executeWorkflowStream(
  mastraClient: MastraClient,
  workflowId: string,
  opts: {
    mode: "start" | "resume";
    runId: string;
    /** Pre-created run handle so start does not create the same run twice. */
    run?: WorkflowRunHandle;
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
    (await raceWithAbort(
      mastraClient.getWorkflow(workflowId).createRun({ runId: opts.runId }),
      opts.signal,
    ));
  let cancelRequested = false;
  const cancelRunOnce = () => {
    if (cancelRequested) return;
    cancelRequested = true;
    cancelRunBestEffort(run);
  };
  let stream: ReadableStream<{ type: string; payload?: unknown; runId?: string }>;
  try {
    const streamPromise =
      opts.mode === "start"
        ? run.stream({ inputData: opts.input ?? {} })
        : run.resumeStream({
            step: opts.stepId,
            resumeData: opts.resumeData ?? {},
          });
    stream = await raceWithAbort(streamPromise, opts.signal, cancelRunOnce);
    await consumeWorkflowChunks(
      stream as ReadableStream<{ type: string; payload?: unknown; runId?: string }>,
      workflowId,
      opts.onEvent,
      opts.signal,
      cancelRunOnce,
    );
  } catch (error) {
    if (opts.signal?.aborted) {
      cancelRunOnce();
      throw abortError(opts.signal);
    }
    throw error;
  }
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
  const run = await raceWithAbort(workflow.createRun(), signal);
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

/**
 * Cancels a workflow run through the official `Run.cancel()` API. Works for
 * running and suspended runs; no local workflow state machine is maintained.
 */
export async function cancelWorkflowRun(
  mastraClient: MastraClient,
  workflowId: string,
  runId: string,
  signal?: AbortSignal,
): Promise<{ message: string }> {
  signal?.throwIfAborted();
  const run = await raceWithAbort(
    mastraClient.getWorkflow(workflowId).createRun({ runId }),
    signal,
  );
  signal?.throwIfAborted();
  const result = await raceWithAbort(run.cancel(), signal);
  return result as { message: string };
}
