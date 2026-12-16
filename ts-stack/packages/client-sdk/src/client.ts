import type { MastraClient } from "@mastra/client-js";
import type {
  ActiveStreamSnapshot,
  ApprovalDecisionRequest,
  ApprovalRequest,
  CreateSessionRequest,
  EvalSummary,
  FormRequest,
  MemorySearchHit,
  Message,
  ModelTier,
  OmniHealthStatus,
  OpenCodeCommandInfo,
  OpenCodeFileReadResult,
  OpenCodeFsEntry,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  QueuedTurnSnapshot,
  RagDocumentSummary,
  RagIngestPathResult,
  RagIngestTextResult,
  RagSearchHit,
  RagStats,
  SendMessageRequest,
  Session,
  SpecialistAgentInfo,
  VoiceStatus,
  VoiceTtsRequest,
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
  WorkspaceListResponse,
} from "@matrix-agent/shared-types";
import * as approvalsApi from "./approvals.ts";
import { getAssetUrl } from "./assets.ts";
import {
  MATRIX_AGENT_ID,
  MATRIX_API,
  MATRIX_RESOURCE_ID,
  WORKING_MEMORY_THREAD_ID,
  MatrixClientError,
  requestJson,
  type FetchLike,
  type OmniHttpContext,
} from "./http.ts";
import { createMatrixMastraClient } from "./mastra-client.ts";
import * as ragApi from "./rag.ts";
import * as sessionsApi from "./sessions.ts";
import {
  streamNetworkTask,
  subscribeEvents,
  type AgentNetworkStreamResult,
  type MastraNetworkChunk,
  type SubscribeEventsHandlers,
} from "./streaming.ts";
import * as voiceApi from "./voice.ts";
import * as workspaceApi from "./workspace.ts";
import type {
  ChatWorkspaceSkillSummary,
  LogStreamSummary,
  LogTailResponse,
  LogsCatalog,
  MCPToolSummary,
  OpenCodeMCPServer,
} from "./workspace.ts";

export interface OmniClientOptions {
  baseUrl: string;
  authToken?: string;
  reconnectBaseDelayMs?: number;
  maxReconnectDelayMs?: number;
  fetch?: FetchLike;
  /** Total attempts for an idempotent sendMessage (including the first). */
  sendMaxAttempts?: number;
  /** Base delay between idempotent send retries, doubled per attempt. */
  sendRetryBaseDelayMs?: number;
}

const RETRYABLE_SEND_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);

function isAbortError(err: unknown): boolean {
  return (
    (typeof err === "object" &&
      err !== null &&
      "name" in err &&
      (err as { name?: unknown }).name === "AbortError") ||
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError")
  );
}

function shouldRetrySend(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortError(err)) return false;
  if (err instanceof MatrixClientError) {
    return RETRYABLE_SEND_STATUSES.has(err.status);
  }
  // Network/fetch failures have no HTTP status and are safe to retry because
  // every attempt carries the same idempotency key.
  return true;
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      typeof DOMException !== "undefined"
        ? new DOMException("Aborted", "AbortError")
        : Object.assign(new Error("Aborted"), { name: "AbortError" }),
    );
  }
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        typeof DOMException !== "undefined"
          ? new DOMException("Aborted", "AbortError")
          : Object.assign(new Error("Aborted"), { name: "AbortError" }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Matrix-AI TypeScript client.
 *
 * Delegates native Mastra capabilities (Memory, Workflows, Voice STT/TTS,
 * Agents, Scores, Datasets, Schedules) to the official `@mastra/client-js`
 * `MastraClient` (`getMastraClient()`), and composes Matrix-specific domain
 * helpers for sessions, messages, approvals, SSE streaming, workspaces, RAG,
 * and local assets.
 */
export class OmniClient {
  public readonly baseUrl: string;
  private readonly authToken?: string;
  private readonly reconnectBaseDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly sendMaxAttempts: number;
  private readonly sendRetryBaseDelayMs: number;
  private readonly fetchImpl: FetchLike;
  private readonly http: OmniHttpContext;
  private mastraClient?: MastraClient;

  constructor(options: OmniClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    this.sendMaxAttempts = Math.max(1, options.sendMaxAttempts ?? 3);
    this.sendRetryBaseDelayMs = Math.max(0, options.sendRetryBaseDelayMs ?? 150);
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.http = {
      baseUrl: this.baseUrl,
      authToken: this.authToken,
      fetchImpl: this.fetchImpl,
      headers: (extra) => this.headers(extra),
    };
  }

  /**
   * Returns a cached official `@mastra/client-js` `MastraClient` bound to this
   * server's `/api/mastra` endpoint with Bearer auth headers wired automatically.
   */
  getMastraClient(): MastraClient {
    if (!this.mastraClient) {
      this.mastraClient = createMatrixMastraClient({
        baseUrl: this.baseUrl,
        authToken: this.authToken,
        fetch: this.fetchImpl,
      });
    }
    return this.mastraClient;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    if (extra) {
      Object.assign(headers, extra);
    }
    return headers;
  }

  // ---------------------------------------------------------------------------
  // Health & Assets
  // ---------------------------------------------------------------------------

  async getHealth(signal?: AbortSignal): Promise<OmniHealthStatus> {
    return requestJson<OmniHealthStatus>(this.http, "getHealth", "/health", { signal });
  }

  getAssetUrl(assetId: string, variant: "full" | "thumb" | "meta" = "full"): string {
    return getAssetUrl(this.http, assetId, variant);
  }

  // ---------------------------------------------------------------------------
  // Workspace, Capabilities, MCP & Logs
  // ---------------------------------------------------------------------------

  listMCPTools(signal?: AbortSignal): Promise<MCPToolSummary[]> {
    return workspaceApi.listMCPTools(this.http, signal);
  }

  listOpenCodeMCP(workspacePath?: string, signal?: AbortSignal): Promise<OpenCodeMCPServer[]> {
    return workspaceApi.listOpenCodeMCP(this.http, workspacePath, signal);
  }

  listProjectCommands(workspace?: string, signal?: AbortSignal): Promise<OpenCodeCommandInfo[]> {
    return workspaceApi.listProjectCommands(this.http, workspace, signal);
  }

  listProjectSkills(workspace?: string, signal?: AbortSignal): Promise<OpenCodeSkillInfo[]> {
    return workspaceApi.listProjectSkills(this.http, workspace, signal);
  }

  listProjectReferences(workspace?: string, signal?: AbortSignal): Promise<OpenCodeReferenceInfo[]> {
    return workspaceApi.listProjectReferences(this.http, workspace, signal);
  }

  readProjectSkillFile(
    id: string,
    path: string,
    workspace: string,
    signal?: AbortSignal,
  ): Promise<OpenCodeFileReadResult> {
    return workspaceApi.readProjectSkillFile(this.http, id, path, workspace, signal);
  }

  findProjectFiles(
    options: { workspacePath?: string; query: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<OpenCodeFsEntry[]> {
    return workspaceApi.findProjectFiles(this.http, options, signal);
  }

  listProjectFiles(
    options: { workspacePath?: string },
    signal?: AbortSignal,
  ): Promise<OpenCodeFsEntry[]> {
    return workspaceApi.listProjectFiles(this.http, options, signal);
  }

  listChatWorkspaceSkills(signal?: AbortSignal): Promise<ChatWorkspaceSkillSummary[]> {
    return workspaceApi.listChatWorkspaceSkills(this.http, signal);
  }

  listWorkspaces(dir?: string, signal?: AbortSignal): Promise<WorkspaceListResponse> {
    return workspaceApi.listWorkspaces(this.http, dir, signal);
  }

  pickWorkspaceFolder(signal?: AbortSignal): Promise<{ path: string | null; cancelled: boolean }> {
    return workspaceApi.pickWorkspaceFolder(this.http, signal);
  }

  getLogsCatalog(signal?: AbortSignal): Promise<LogsCatalog> {
    return workspaceApi.getLogsCatalog(this.http, signal);
  }

  getLogTail(
    stream: LogStreamSummary["id"],
    lines = 500,
    signal?: AbortSignal,
  ): Promise<LogTailResponse> {
    return workspaceApi.getLogTail(this.http, stream, lines, signal);
  }

  // ---------------------------------------------------------------------------
  // Sessions, Messages & Forms
  // ---------------------------------------------------------------------------

  listForms(sessionId: string, signal?: AbortSignal): Promise<FormRequest[]> {
    return sessionsApi.listForms(this.http, sessionId, signal);
  }

  replyForm(
    sessionId: string,
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
    signal?: AbortSignal,
  ): Promise<void> {
    return sessionsApi.replyForm(this.http, sessionId, formId, answer, signal);
  }

  cancelForm(
    sessionId: string,
    formId: string,
    message?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return sessionsApi.cancelForm(this.http, sessionId, formId, message, signal);
  }

  createSession(input: CreateSessionRequest, signal?: AbortSignal): Promise<Session> {
    return sessionsApi.createSession(this.http, input, signal);
  }

  listSessions(mode?: "chat" | "code", signal?: AbortSignal): Promise<Session[]> {
    return sessionsApi.listSessions(this.http, mode, signal);
  }

  getSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{
    session: Session;
    messages: Message[];
    activeStream?: ActiveStreamSnapshot | null;
    queuedTurns?: QueuedTurnSnapshot[];
  }> {
    return sessionsApi.getSession(this.http, sessionId, signal);
  }

  renameSession(sessionId: string, title: string, signal?: AbortSignal): Promise<Session> {
    return sessionsApi.renameSession(this.http, sessionId, title, signal);
  }

  updateSessionWorkspace(
    sessionId: string,
    workspacePath: string,
    signal?: AbortSignal,
  ): Promise<Session> {
    return sessionsApi.updateSessionWorkspace(this.http, sessionId, workspacePath, signal);
  }

  deleteSession(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<{ deleted: boolean; sessionId: string }> {
    return sessionsApi.deleteSession(this.http, sessionId, signal);
  }

  async sendMessage(
    sessionId: string,
    input: SendMessageRequest,
    signal?: AbortSignal,
  ): Promise<{ accepted: boolean; messageId: string; deduplicated?: boolean }> {
    // Generate the idempotency key once per logical send and reuse it for every
    // internal retry, even when the first attempt failed after reaching the
    // server (lost response / 5xx). Callers retrying manually can pass the same
    // clientRequestId explicitly.
    const clientRequestId = input.clientRequestId?.trim() || crypto.randomUUID();
    const payload = { ...input, clientRequestId };
    let lastError: unknown;
    for (let attempt = 0; attempt < this.sendMaxAttempts; attempt += 1) {
      try {
        return await sessionsApi.sendMessage(
          this.http,
          sessionId,
          payload,
          signal,
        );
      } catch (err) {
        lastError = err;
        if (attempt + 1 >= this.sendMaxAttempts || !shouldRetrySend(err, signal)) {
          throw err;
        }
        const delayMs = this.sendRetryBaseDelayMs * 2 ** attempt;
        await waitForRetry(delayMs, signal);
      }
    }
    throw lastError;
  }

  abortSession(
    sessionId: string,
    signal?: AbortSignal,
    options?: { messageId?: string },
  ): Promise<{ aborted: boolean }> {
    return sessionsApi.abortSession(this.http, sessionId, signal, options);
  }

  truncateSession(
    sessionId: string,
    input: { deleteCount: number; restoreFiles?: boolean },
    signal?: AbortSignal,
  ): Promise<{
    deletedCount: number;
    remainingCount: number;
    remoteRevert?: { reverted: boolean; error?: string };
  }> {
    return sessionsApi.truncateSession(this.http, sessionId, input, signal);
  }

  // ---------------------------------------------------------------------------
  // Approvals
  // ---------------------------------------------------------------------------

  listPendingApprovals(signal?: AbortSignal): Promise<ApprovalRequest[]> {
    return approvalsApi.listPendingApprovals(this.http, signal);
  }

  submitApprovalDecision(
    approvalId: string,
    input: ApprovalDecisionRequest,
    signal?: AbortSignal,
  ): Promise<ApprovalRequest> {
    return approvalsApi.submitApprovalDecision(this.http, approvalId, input, signal);
  }

  // ---------------------------------------------------------------------------
  // Mastra Native Memory (via `@mastra/client-js`)
  // ---------------------------------------------------------------------------

  async getWorkingMemory(): Promise<string> {
    const workingMemory = await this.getMastraClient().getWorkingMemory({
      agentId: MATRIX_AGENT_ID,
      threadId: WORKING_MEMORY_THREAD_ID,
      resourceId: MATRIX_RESOURCE_ID,
    });
    if (typeof workingMemory === "string") return workingMemory;
    if (workingMemory == null) return "";
    return JSON.stringify(workingMemory);
  }

  async updateWorkingMemory(content: string): Promise<{ saved: boolean; id?: string }> {
    await this.getMastraClient().updateWorkingMemory({
      agentId: MATRIX_AGENT_ID,
      threadId: WORKING_MEMORY_THREAD_ID,
      workingMemory: content,
      resourceId: MATRIX_RESOURCE_ID,
    });
    return { saved: true, id: MATRIX_RESOURCE_ID };
  }

  async searchMemories(query: string, limit = 8): Promise<MemorySearchHit[]> {
    const response = await this.getMastraClient().searchMemory({
      agentId: MATRIX_AGENT_ID,
      resourceId: MATRIX_RESOURCE_ID,
      searchQuery: query,
      memoryConfig: {
        semanticRecall: { topK: limit, messageRange: { before: 0, after: 0 } },
      },
    });
    return response.results;
  }

  // ---------------------------------------------------------------------------
  // Mastra Native Workflows (via `@mastra/client-js`)
  // ---------------------------------------------------------------------------

  async listWorkflows(): Promise<WorkflowSummary[]> {
    const data = await this.getMastraClient().listWorkflows();
    return Object.entries(data).map(([id, info]) => ({
      id,
      name: info?.name ?? id,
      description: info?.description ?? "",
      supportsSuspendResume: true,
    }));
  }

  private async getWorkflowRun(workflowId: string, runId: string): Promise<WorkflowRunResult> {
    let run: {
      runId?: string;
      status?: string;
      result?: unknown;
      error?: unknown;
      payload?: unknown;
      activeStepsPath?: Record<string, number[]>;
    };
    try {
      run = await this.getMastraClient().getWorkflow(workflowId).runById(runId);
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

  private async consumeWorkflowChunks(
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

  private async executeWorkflowStream(
    workflowId: string,
    opts: {
      mode: "start" | "resume";
      runId: string;
      input?: Record<string, unknown>;
      stepId?: string;
      resumeData?: Record<string, unknown>;
      onEvent?: (event: WorkflowStreamEventEnvelope) => void;
      signal?: AbortSignal;
    },
  ): Promise<WorkflowRunResult> {
    const workflow = this.getMastraClient().getWorkflow(workflowId);
    const run = await workflow.createRun({ runId: opts.runId });
    const stream =
      opts.mode === "start"
        ? await run.stream({ inputData: opts.input ?? {}, closeOnSuspend: false })
        : await run.resumeStream({
            step: opts.stepId,
            resumeData: opts.resumeData ?? {},
          });
    await this.consumeWorkflowChunks(
      stream as ReadableStream<{ type: string; payload?: unknown; runId?: string }>,
      workflowId,
      opts.onEvent,
    );
    return this.getWorkflowRun(workflowId, opts.runId);
  }

  async streamWorkflow(
    workflowId: string,
    input: Record<string, unknown> = {},
    onEvent?: (event: WorkflowStreamEventEnvelope) => void,
    signal?: AbortSignal,
  ): Promise<WorkflowRunResult> {
    const { runId } = await this.getMastraClient().getWorkflow(workflowId).createRun();
    return this.executeWorkflowStream(workflowId, {
      mode: "start",
      runId,
      input,
      onEvent,
      signal,
    });
  }

  async resumeWorkflowStream(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
    onEvent?: (event: WorkflowStreamEventEnvelope) => void,
    signal?: AbortSignal,
  ): Promise<WorkflowRunResult> {
    return this.executeWorkflowStream(workflowId, {
      mode: "resume",
      runId,
      stepId,
      resumeData,
      onEvent,
      signal,
    });
  }

  // ---------------------------------------------------------------------------
  // RAG Knowledge Base
  // ---------------------------------------------------------------------------

  listRagDocuments(
    limit = 100,
    signal?: AbortSignal,
  ): Promise<{ stats: RagStats; documents: RagDocumentSummary[] }> {
    return ragApi.listRagDocuments(this.http, limit, signal);
  }

  ingestRagPath(
    input: {
      path: string;
      recursive?: boolean;
      maxFiles?: number;
      extract?: ragApi.RagExtractRequestOptions;
      force?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<RagIngestPathResult> {
    return ragApi.ingestRagPath(this.http, input, signal);
  }

  ingestRagText(
    input: {
      title: string;
      content: string;
      source?: string;
      docType?: "markdown" | "text" | "json" | "html";
      extract?: ragApi.RagExtractRequestOptions;
      force?: boolean;
    },
    signal?: AbortSignal,
  ): Promise<RagIngestTextResult> {
    return ragApi.ingestRagText(this.http, input, signal);
  }

  queryRag(
    input: {
      query: string;
      topK?: number;
      minSimilarity?: number;
      sourcePrefix?: string;
      mode?: "hybrid" | "graph";
      rerank?: boolean;
      rerankWeights?: { semantic?: number; vector?: number; position?: number };
      randomWalkSteps?: number;
      restartProb?: number;
      graphThreshold?: number;
      modelTier?: ModelTier;
    },
    signal?: AbortSignal,
  ): Promise<{
    query: string;
    mode?: "hybrid" | "graph";
    reranked?: boolean;
    count: number;
    results: RagSearchHit[];
  }> {
    return ragApi.queryRag(this.http, input, signal);
  }

  deleteRagDocument(
    id: string,
    signal?: AbortSignal,
  ): Promise<{ deleted: boolean; id: string }> {
    return ragApi.deleteRagDocument(this.http, id, signal);
  }

  // ---------------------------------------------------------------------------
  // Agent Network & Evals
  // ---------------------------------------------------------------------------

  listNetworkAgents(
    signal?: AbortSignal,
  ): Promise<{ networkName: string; agents: SpecialistAgentInfo[] }> {
    return requestJson(this.http, "listNetworkAgents", `${MATRIX_API}/network/agents`, { signal });
  }

  streamNetworkTask(
    input: { task: string; modelTier?: string },
    onChunk?: (chunk: MastraNetworkChunk) => void,
    signal?: AbortSignal,
  ): Promise<AgentNetworkStreamResult> {
    return streamNetworkTask(this.getMastraClient(), input, onChunk, signal);
  }

  getEvalsSummary(limit = 30, signal?: AbortSignal): Promise<EvalSummary> {
    return requestJson<EvalSummary>(
      this.http,
      "getEvalsSummary",
      `${MATRIX_API}/evals?limit=${limit}`,
      { signal },
    );
  }

  // ---------------------------------------------------------------------------
  // Voice (native Mastra STT/TTS + Matrix status/realtime WS)
  // ---------------------------------------------------------------------------

  getVoiceStatus(signal?: AbortSignal): Promise<VoiceStatus> {
    return voiceApi.getVoiceStatus(this.http, signal);
  }

  transcribeAudio(
    audio: Blob | ArrayBuffer | Uint8Array,
    options?: {
      filename?: string;
      mimeType?: string;
      language?: string;
      prompt?: string;
    },
  ): Promise<{ text: string }> {
    return voiceApi.transcribeAudio(this.getMastraClient(), audio, options);
  }

  synthesizeSpeech(
    input: VoiceTtsRequest,
    signal?: AbortSignal,
  ): Promise<{ blob: Blob; contentType: string }> {
    return voiceApi.synthesizeSpeech(this.getMastraClient(), input, signal);
  }

  getVoiceRealtimeUrl(params?: {
    sessionId?: string;
    speaker?: string;
    language?: string;
    modelTier?: "local" | "cloud-fast";
    sampleRate?: number;
  }): string {
    return voiceApi.getVoiceRealtimeUrl(this.http, params);
  }

  // ---------------------------------------------------------------------------
  // Unified Matrix SSE Stream
  // ---------------------------------------------------------------------------

  subscribeEvents(
    sessionId: string | null,
    handlers: SubscribeEventsHandlers,
  ): () => void {
    return subscribeEvents(
      this.http,
      {
        reconnectBaseDelayMs: this.reconnectBaseDelayMs,
        maxReconnectDelayMs: this.maxReconnectDelayMs,
      },
      sessionId,
      handlers,
    );
  }
}
