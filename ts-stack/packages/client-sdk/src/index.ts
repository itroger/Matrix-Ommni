import {
  type ApprovalDecisionRequest,
  type ApprovalRequest,
  type CodeDiffPayload,
  type CreateSessionRequest,
  type EngineKind,
  type FormRequest,
  type Message,
  type OmniSSEEvent,
  OmniSSEEventSchema,
  type SendMessageRequest,
  type Session,
  type SwitchModeRequest,
  type TranscriptPart,
} from "@matrix-agent/shared-types";

// Shared pure transcript/tool logic and the framework-agnostic SSE reducer
// used by both the Web workbench and the CLI TUI.
export * from "./omni-transcript.ts";
export * from "./omni-sse-reducer.ts";

export interface ActiveStreamToolSnapshot {
  callId: string;
  engine: EngineKind;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "success" | "error";
  result?: unknown;
  startedAt: string;
  completedAt?: string;
}

export interface ActiveStreamSnapshot {
  sessionId: string;
  messageId: string;
  engine: EngineKind;
  modelId?: string;
  content: string;
  reasoning: string;
  tools: ActiveStreamToolSnapshot[];
  parts?: TranscriptPart[];
  diffs: CodeDiffPayload[];
  startedAt: string;
  updatedAt: string;
}

export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "closed";

/**
 * A turn accepted via HTTP 202 but still queued behind the session's active
 * turn (mirrors `contracts/schemas/server.schema.json#/$defs/QueuedTurnSnapshot`).
 * Its user message is not persisted yet.
 */
export interface QueuedTurnSnapshot {
  messageId: string;
  content: string;
  platform: "cli" | "web" | "macos" | "ios";
  enqueuedAt: string;
}

export interface HealthStatus {
  status: "ok" | "degraded";
  timestamp: string;
  services: {
    postgres: { ok: boolean; error?: string };
    mlxLocal: { ok: boolean; latencyMs: number; error?: string };
    opencodeV2?: { ok: boolean; version?: string; error?: string };
    cloud?: { configured: boolean; baseUrl: string; model: string; provider: string };
    mlxModels?: Array<{ id: string; role: "primary" | "fast" }>;
    mlxQueue: {
      running: boolean;
      activeLabel: string | null;
      pendingCount: number;
      completedCount: number;
    };
    sseConnections: number;
    mcpToolsCount: number;
  };
}

export interface WorkspaceDirectoryEntry {
  name: string;
  path: string;
  isGitRepo: boolean;
}

export interface WorkspaceListResponse {
  defaultWorkspace: string;
  currentDir: string;
  parentDir: string | null;
  entries: WorkspaceDirectoryEntry[];
}

export interface MCPToolSummary {
  name: string;
  serverId: string;
  description: string;
  riskLevel: string;
  inputSchema: Record<string, unknown>;
}

export interface OpenCodeMCPServer {
  name: string;
  title?: string;
  status: string;
}

export interface MemorySearchHit {
  id: string;
  kind: string;
  sourceMode: string;
  content: string;
  importance: number;
  similarity?: number;
  createdAt: string;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  supportsSuspendResume: boolean;
}

export interface WorkflowRunResult {
  runId: string;
  workflowId: string;
  status: "success" | "suspended" | "failed";
  suspendedSteps?: string[][];
  suspendPayload?: {
    message?: string;
    suggestedTitle?: string;
    briefingPreview?: string;
    [key: string]: unknown;
  };
  result?: Record<string, unknown>;
  error?: string;
}

export interface RagStats {
  documentCount: number;
  chunkCount: number;
}

export interface RagDocumentSummary {
  id: string;
  source: string;
  title: string;
  docType: string;
  contentHash: string;
  chunkCount: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RagSearchHit {
  chunkId: string;
  documentId: string;
  source: string;
  title: string;
  docType: string;
  chunkIndex: number;
  content: string;
  similarity: number;
  metadata: Record<string, unknown>;
}

export interface RagIngestPathResult {
  targetPath: string;
  indexedCount: number;
  skippedCount: number;
  failedCount: number;
  totalChunks: number;
  files: Array<{
    source: string;
    title: string;
    status: "indexed" | "skipped" | "failed";
    chunkCount?: number;
    error?: string;
  }>;
}

export interface RagIngestTextResult {
  document: RagDocumentSummary;
  skipped: boolean;
  chunkCount: number;
}

export interface SpecialistAgentInfo {
  id: string;
  name: string;
  role: string;
  capabilities: string[];
}

export interface EvalScores {
  relevancy: number;
  completeness: number;
  safety: number;
  faithfulness?: number;
  overall: number;
}

export interface EvalRunRecord {
  id: string;
  source: "chat" | "network" | "manual";
  sessionId?: string;
  modelId?: string;
  inputPreview: string;
  outputPreview: string;
  scores: EvalScores;
  createdAt: string;
}

export interface EvalSummary {
  totalRuns: number;
  averages: {
    relevancy: number;
    completeness: number;
    safety: number;
    overall: number;
  };
  recent: EvalRunRecord[];
}

export interface AgentNetworkRunResult {
  networkName: string;
  traceId: string;
  modelId: string;
  durationMs: number;
  finalAnswer: string;
  delegatedAgents: string[];
  interactionHistory: Record<
    string,
    Array<{ input: string; output: string; timestamp: string }>
  >;
  interactionSummary: string;
  evaluation: EvalRunRecord;
}

export interface TelemetrySpanRecord {
  traceId: string;
  spanId: string;
  name: string;
  status: "ok" | "error";
  startTime: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  errorMessage?: string;
}

export interface TelemetrySummary {
  serviceName: string;
  otelEnabled: boolean;
  otlpEndpoint: string | null;
  totalSpans: number;
  errorCount: number;
  avgDurationMs: number;
  byOperation: Record<string, { count: number; avgDurationMs: number; errorCount: number }>;
}

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface OmniClientOptions {
  baseUrl: string;
  authToken?: string;
  reconnectBaseDelayMs?: number;
  maxReconnectDelayMs?: number;
  fetch?: FetchLike;
}

export class OmniClient {
  public readonly baseUrl: string;
  private readonly authToken?: string;
  private readonly reconnectBaseDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: OmniClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.authToken = options.authToken;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 15000;
    this.fetchImpl = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.authToken) {
      headers["Authorization"] = `Bearer ${this.authToken}`;
    }
    return headers;
  }

  async getHealth(): Promise<HealthStatus> {
    const res = await this.fetchImpl(`${this.baseUrl}/health`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getHealth failed: ${res.status}`);
    return (await res.json()) as HealthStatus;
  }

  async listMCPTools(): Promise<MCPToolSummary[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/mcp/tools`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listMCPTools failed: ${res.status}`);
    const data = (await res.json()) as { tools: MCPToolSummary[] };
    return data.tools;
  }

  async listOpenCodeMCP(workspacePath?: string): Promise<OpenCodeMCPServer[]> {
    const query = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/mcp${query}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listOpenCodeMCP failed: ${res.status}`);
    const data = (await res.json()) as { servers: OpenCodeMCPServer[] };
    return data.servers;
  }

  async listForms(sessionId: string): Promise<FormRequest[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}/forms`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listForms failed: ${res.status}`);
    const data = (await res.json()) as { forms: FormRequest[] };
    return data.forms;
  }

  async replyForm(
    sessionId: string,
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ): Promise<void> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${sessionId}/forms/${encodeURIComponent(formId)}/reply`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ answer }),
      },
    );
    if (!res.ok) throw new Error(`replyForm failed: ${res.status} ${await res.text()}`);
  }

  async cancelForm(sessionId: string, formId: string, message?: string): Promise<void> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${sessionId}/forms/${encodeURIComponent(formId)}/cancel`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(message ? { message } : {}),
      },
    );
    if (!res.ok) throw new Error(`cancelForm failed: ${res.status} ${await res.text()}`);
  }

  async createSession(input: CreateSessionRequest): Promise<Session> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`createSession failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { session: Session };
    return data.session;
  }

  async listSessions(mode?: "chat" | "code"): Promise<Session[]> {
    const query = mode ? `?mode=${encodeURIComponent(mode)}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions${query}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listSessions failed: ${res.status}`);
    const data = (await res.json()) as { sessions: Session[] };
    return data.sessions;
  }

  async getSession(sessionId: string): Promise<{
    session: Session;
    messages: Message[];
    activeStream?: ActiveStreamSnapshot | null;
    /** Turns accepted (202) but still queued; not persisted yet. */
    queuedTurns?: QueuedTurnSnapshot[];
  }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getSession failed: ${res.status}`);
    return (await res.json()) as {
      session: Session;
      messages: Message[];
      activeStream?: ActiveStreamSnapshot | null;
      queuedTurns?: QueuedTurnSnapshot[];
    };
  }

  async renameSession(sessionId: string, title: string): Promise<Session> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify({ title }),
    });
    if (!res.ok) throw new Error(`renameSession failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { session: Session };
    return data.session;
  }

  async updateSessionWorkspace(sessionId: string, workspacePath: string): Promise<Session> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify({ workspacePath }),
    });
    if (!res.ok) throw new Error(`updateSessionWorkspace failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { session: Session };
    return data.session;
  }

  async listWorkspaces(dir?: string): Promise<WorkspaceListResponse> {
    const query = dir ? `?dir=${encodeURIComponent(dir)}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/workspaces${query}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listWorkspaces failed: ${res.status}`);
    return (await res.json()) as WorkspaceListResponse;
  }

  async pickWorkspaceFolder(): Promise<{ path: string | null; cancelled: boolean }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/workspaces/pick`, {
      method: "POST",
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`pickWorkspaceFolder failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { path: string | null; cancelled: boolean };
  }

  async deleteSession(sessionId: string): Promise<{ deleted: boolean; sessionId: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`deleteSession failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { deleted: boolean; sessionId: string };
  }

  async switchMode(sessionId: string, input: SwitchModeRequest): Promise<Session> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}/mode`, {
      method: "PATCH",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`switchMode failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { session: Session };
    return data.session;
  }

  async sendMessage(sessionId: string, input: SendMessageRequest): Promise<{ accepted: boolean; messageId: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}/messages`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`sendMessage failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { accepted: boolean; messageId: string };
  }

  async abortSession(sessionId: string): Promise<{ aborted: boolean }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}/abort`, {
      method: "POST",
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`abortSession failed: ${res.status}`);
    return (await res.json()) as { aborted: boolean };
  }

  /**
   * Truncates a session's persisted history.
   *
   * Provide exactly one cut anchor:
   * - `keepCount`: keep the OLDEST N rows (absolute cut).
   * - `deleteCount`: remove the NEWEST N rows. Clients rendering only the
   *   latest history window must use this, since an absolute `keepCount`
   *   derived from a windowed view shifts the cut and can destroy history.
   */
  async truncateSession(
    sessionId: string,
    input: { keepCount?: number; deleteCount?: number; restoreFiles?: boolean },
  ): Promise<{
    deletedCount: number;
    remainingCount: number;
    remoteRevert?: { reverted: boolean; error?: string };
  }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}/truncate`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        ...(input.keepCount === undefined ? {} : { keepCount: input.keepCount }),
        ...(input.deleteCount === undefined ? {} : { deleteCount: input.deleteCount }),
        ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
      }),
    });
    if (!res.ok) throw new Error(`truncateSession failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as {
      deletedCount: number;
      remainingCount: number;
      remoteRevert?: { reverted: boolean; error?: string };
    };
  }

  async listPendingApprovals(): Promise<ApprovalRequest[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/approvals/pending`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listPendingApprovals failed: ${res.status}`);
    const data = (await res.json()) as { approvals: ApprovalRequest[] };
    return data.approvals;
  }

  async submitApprovalDecision(approvalId: string, input: ApprovalDecisionRequest): Promise<ApprovalRequest> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`submitApprovalDecision failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { approval: ApprovalRequest };
    return data.approval;
  }

  // ---------------------------------------------------------------------------
  // Mastra Memory (Working Memory + pgvector Semantic Recall)
  // ---------------------------------------------------------------------------

  async getWorkingMemory(): Promise<string> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/memory/working`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getWorkingMemory failed: ${res.status}`);
    const data = (await res.json()) as { content?: string };
    return data.content ?? "";
  }

  async updateWorkingMemory(content: string): Promise<{ saved: boolean; id?: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/memory/working`, {
      method: "PUT",
      headers: this.headers(),
      body: JSON.stringify({ content }),
    });
    if (!res.ok) throw new Error(`updateWorkingMemory failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { saved: boolean; id?: string };
  }

  async searchMemories(query: string, limit = 8): Promise<MemorySearchHit[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/memory/search?${params.toString()}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`searchMemories failed: ${res.status}`);
    const data = (await res.json()) as { memories?: MemorySearchHit[] };
    return data.memories ?? [];
  }

  // ---------------------------------------------------------------------------
  // Mastra vNext Workflows (with suspend/resume)
  // ---------------------------------------------------------------------------

  async listWorkflows(): Promise<WorkflowSummary[]> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/workflows`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listWorkflows failed: ${res.status}`);
    const data = (await res.json()) as { workflows?: WorkflowSummary[] };
    return data.workflows ?? [];
  }

  async runWorkflow(workflowId: string, input: Record<string, unknown> = {}): Promise<WorkflowRunResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/workflows/${encodeURIComponent(workflowId)}/run`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`runWorkflow failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as WorkflowRunResult;
  }

  async resumeWorkflow(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<WorkflowRunResult> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/resume`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ stepId, resumeData }),
      },
    );
    if (!res.ok) throw new Error(`resumeWorkflow failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as WorkflowRunResult;
  }

  // ---------------------------------------------------------------------------
  // Mastra RAG Local Knowledge Base (@mastra/rag + pgvector)
  // ---------------------------------------------------------------------------

  async listRagDocuments(limit = 100): Promise<{ stats: RagStats; documents: RagDocumentSummary[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/documents?limit=${limit}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listRagDocuments failed: ${res.status}`);
    return (await res.json()) as { stats: RagStats; documents: RagDocumentSummary[] };
  }

  async ingestRagPath(input: {
    path: string;
    recursive?: boolean;
    maxFiles?: number;
  }): Promise<RagIngestPathResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/ingest`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`ingestRagPath failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as RagIngestPathResult;
  }

  async ingestRagText(input: {
    title: string;
    content: string;
    source?: string;
    docType?: "markdown" | "text" | "json" | "html";
  }): Promise<RagIngestTextResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/ingest`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`ingestRagText failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as RagIngestTextResult;
  }

  async queryRag(input: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
  }): Promise<{ query: string; count: number; results: RagSearchHit[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/query`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`queryRag failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { query: string; count: number; results: RagSearchHit[] };
  }

  async deleteRagDocument(id: string): Promise<{ deleted: boolean; id: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/documents/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`deleteRagDocument failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { deleted: boolean; id: string };
  }

  // ---------------------------------------------------------------------------
  // Mastra Agent Network, Evals & OTel Telemetry
  // ---------------------------------------------------------------------------

  async listNetworkAgents(): Promise<{ networkName: string; agents: SpecialistAgentInfo[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/network/agents`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listNetworkAgents failed: ${res.status}`);
    return (await res.json()) as { networkName: string; agents: SpecialistAgentInfo[] };
  }

  async runNetworkTask(input: { task: string; modelTier?: string }): Promise<AgentNetworkRunResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/network/run`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`runNetworkTask failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as AgentNetworkRunResult;
  }

  async getEvalsSummary(limit = 30): Promise<EvalSummary> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/evals?limit=${limit}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getEvalsSummary failed: ${res.status}`);
    return (await res.json()) as EvalSummary;
  }

  async getTelemetryTraces(limit = 50): Promise<{ summary: TelemetrySummary; spans: TelemetrySpanRecord[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/telemetry/traces?limit=${limit}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getTelemetryTraces failed: ${res.status}`);
    return (await res.json()) as { summary: TelemetrySummary; spans: TelemetrySpanRecord[] };
  }

  /**
   * Subscribes to the unified SSE stream with exponential backoff reconnect and Last-Event-ID replay.
   */
  subscribeEvents(
    sessionId: string | null,
    handlers: {
      onEvent: (event: OmniSSEEvent) => void;
      onStateChange?: (state: ConnectionState) => void;
      onError?: (error: Error) => void;
    },
  ): () => void {
    let closed = false;
    let attempt = 0;
    let lastEventId: string | null = null;
    let controller: AbortController | null = null;

    const setState = (state: ConnectionState) => handlers.onStateChange?.(state);

    const connect = async () => {
      if (closed) return;
      setState(attempt === 0 ? "connecting" : "reconnecting");
      controller = new AbortController();

      const endpoint = sessionId
        ? `${this.baseUrl}/api/v1/sessions/${sessionId}/events`
        : `${this.baseUrl}/api/v1/events`;

      const headers: Record<string, string> = {
        Accept: "text/event-stream",
      };
      if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;
      if (lastEventId) headers["Last-Event-ID"] = lastEventId;

      try {
        const res = await this.fetchImpl(endpoint, { headers, signal: controller.signal });
        if (!res.ok || !res.body) {
          throw new Error(`SSE stream failed with HTTP ${res.status}`);
        }

        attempt = 0;
        setState("connected");

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (!closed) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";

          for (const frame of frames) {
            let dataLine = "";
            for (const line of frame.split("\n")) {
              if (line.startsWith("id:")) {
                lastEventId = line.slice(3).trim();
              } else if (line.startsWith("data:")) {
                dataLine += line.slice(5).trim();
              }
            }
            if (!dataLine) continue;
            try {
              const parsed = OmniSSEEventSchema.parse(JSON.parse(dataLine));
              handlers.onEvent(parsed);
            } catch (err) {
              handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
            }
          }
        }
      } catch (err) {
        if (!closed) {
          handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }

      if (!closed) {
        attempt += 1;
        const delay = Math.min(this.reconnectBaseDelayMs * 2 ** (attempt - 1), this.maxReconnectDelayMs);
        setTimeout(connect, delay);
      }
    };

    void connect();

    return () => {
      closed = true;
      controller?.abort();
      setState("closed");
    };
  }
}
