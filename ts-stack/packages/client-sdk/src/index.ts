import {
  type ActiveStreamSnapshot,
  type AgentNetworkRunResult,
  type AgentNetworkStreamEvent,
  type AgentNetworkStreamEventType,
  type ApprovalDecisionRequest,
  type ApprovalRequest,
  type CreateSessionRequest,
  type EngineKind,
  type EvalBatchResult,
  type EvalMetricInfo,
  type EvalRunRecord,
  type EvalsBatchRequest,
  type EvalsRunRequest,
  type EvalSummary,
  type FormRequest,
  type MemorySearchHit,
  type Message,
  type ModelTier,
  type OmniSSEEvent,
  OmniSSEEventSchema,
  type OpenCodeAgentMention,
  type OpenCodeCommandInfo,
  type OpenCodeFileReadResult,
  type OpenCodeFileReference,
  type OpenCodeFsEntry,
  type OpenCodeFsWriteRequest,
  type OpenCodeFsWriteResult,
  type OpenCodeMentionRange,
  type OpenCodeReferenceInfo,
  type OpenCodeReferenceSource,
  type OpenCodeSkillInfo,
  type OpenCodeSkillMention,
  type QueuedTurnSnapshot,
  type RagDocumentSummary,
  type RagIngestPathResult,
  type RagIngestTextResult,
  type RagSearchHit,
  type RagStats,
  type SendMessageRequest,
  type Session,
  type SessionCommandRequest,
  type SessionCommandResponse,
  type SessionSkillRequest,
  type SessionSkillResponse,
  type SpecialistAgentInfo,
  type SwitchModeRequest,
  type TelemetrySpanRecord,
  type TelemetrySummary,
  type VoiceSpeaker,
  type VoiceStatus,
  type VoiceSttResult,
  type VoiceTtsRequest,
  type WorkflowSummary,
  type WorkflowRunResult,
  type WorkflowStreamEventEnvelope,
  type WorkspaceListResponse,
} from "@matrix-agent/shared-types";

// Shared pure transcript/tool logic and the framework-agnostic SSE reducer
// used by both the Web workbench and the CLI TUI.
export * from "./omni-transcript.ts";
export * from "./omni-sse-reducer.ts";

/**
 * Wire types for REST/SSE payloads are GENERATED from contracts/schemas/*.json
 * (bun contracts/codegen/generate.ts) and re-exported here so existing client
 * import paths keep working. Do NOT hand-copy them: hand copies drift from the
 * server contract (that is how byOperation / interactionHistory / files /
 * args / result went missing before).
 */
export type {
  ActiveStreamToolSnapshot,
  ActiveStreamSnapshot,
  QueuedTurnSnapshot,
  WorkspaceDirectoryEntry,
  WorkspaceListResponse,
  MemorySearchHit,
  WorkflowSummary,
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  RagStats,
  RagDocumentSummary,
  RagSearchHit,
  RagIngestPathResult,
  RagIngestTextResult,
  SpecialistAgentInfo,
  EvalScores,
  EvalRunRecord,
  EvalSummary,
  EvalMetricInfo,
  EvalBatchResult,
  EvalsBatchRequest,
  EvalsRunRequest,
  AgentNetworkRunResult,
  AgentNetworkStreamEvent,
  AgentNetworkStreamEventType,
  TelemetrySpanRecord,
  TelemetrySummary,
  VoiceSpeaker,
  VoiceProviderInfo,
  VoiceRealtimeInfo,
  VoiceStatus,
  VoiceTtsRequest,
  VoiceSttResult,
  OpenCodeCommandInfo,
  OpenCodeSkillInfo,
  OpenCodeReferenceSource,
  OpenCodeReferenceInfo,
  OpenCodeFsEntry,
  OpenCodeFileReadResult,
  OpenCodeFsWriteRequest,
  OpenCodeFsWriteResult,
  OpenCodeMentionRange,
  OpenCodeFileReference,
  OpenCodeAgentMention,
  OpenCodeSkillMention,
  SessionCommandRequest,
  SessionCommandResponse,
  SessionSkillRequest,
  SessionSkillResponse,
} from "@matrix-agent/shared-types";

export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "closed";

export interface HealthStatus {
  status: "ok" | "degraded";
  timestamp: string;
  services: {
    postgres: { ok: boolean; error?: string };
    mlxLocal: { ok: boolean; latencyMs: number; error?: string };
    opencodeV2?: { ok: boolean; version?: string; error?: string };
    cloud?: { configured: boolean; baseUrl: string; model: string; provider: string };
    imageGen?: { ok: boolean; model: string; baseUrl: string; error?: string };
    embedding?: { mode: "neural" | "local-fallback"; provider: string; model: string; endpoint: string | null };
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

export interface ModelsCatalog {
  mode: "chat" | "code";
  models: Array<{
    tier: "local" | "cloud-fast";
    provider: string;
    source: string;
    modelId: string;
    configured: boolean;
    role?: "primary" | "fast";
    default?: boolean;
  }>;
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

export interface LogStreamSummary {
  id: "combined" | "stdout" | "stderr";
  file: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface LogsCatalog {
  dir: string;
  streams: LogStreamSummary[];
}

export interface LogTailResponse {
  stream: string;
  file: string;
  sizeBytes: number;
  truncated: boolean;
  lines: number;
  content: string;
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

  /**
   * Selectable models for a mode: local MLX entries plus the configured
   * default cloud model. Cloud turns always run the provider default
   * (DeepSeek `DEEPSEEK_MODEL`).
   */
  async getModels(mode: "chat" | "code"): Promise<ModelsCatalog> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/models?mode=${mode}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getModels failed: ${res.status}`);
    return (await res.json()) as ModelsCatalog;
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

  async listOpenCodeCommands(workspacePath?: string): Promise<OpenCodeCommandInfo[]> {
    const query = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/commands${query}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listOpenCodeCommands failed: ${res.status}`);
    const data = (await res.json()) as { commands: OpenCodeCommandInfo[] };
    return data.commands;
  }

  async listOpenCodeSkills(workspacePath?: string): Promise<OpenCodeSkillInfo[]> {
    const query = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/skills${query}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listOpenCodeSkills failed: ${res.status}`);
    const data = (await res.json()) as { skills: OpenCodeSkillInfo[] };
    return data.skills;
  }

  async readOpenCodeSkillFile(
    skillId: string,
    path: string,
    workspacePath?: string,
  ): Promise<OpenCodeFileReadResult> {
    const params = new URLSearchParams({ path });
    if (workspacePath) params.set("workspace", workspacePath);
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/opencode/skills/${encodeURIComponent(skillId)}/file?${params.toString()}`,
      { headers: this.headers() },
    );
    if (!res.ok) throw new Error(`readOpenCodeSkillFile failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as OpenCodeFileReadResult;
  }

  async listOpenCodeReferences(workspacePath?: string): Promise<OpenCodeReferenceInfo[]> {
    const query = workspacePath ? `?workspace=${encodeURIComponent(workspacePath)}` : "";
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/references${query}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listOpenCodeReferences failed: ${res.status}`);
    const data = (await res.json()) as { references: OpenCodeReferenceInfo[] };
    return data.references;
  }

  async findOpenCodeFiles(options: {
    query: string;
    type?: "file" | "directory";
    limit?: number;
    workspacePath?: string;
  }): Promise<OpenCodeFsEntry[]> {
    const params = new URLSearchParams({ query: options.query });
    if (options.type) params.set("type", options.type);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    if (options.workspacePath) params.set("workspace", options.workspacePath);
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/fs/find?${params.toString()}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`findOpenCodeFiles failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { entries: OpenCodeFsEntry[] };
    return data.entries;
  }

  async listOpenCodeFiles(options?: {
    path?: string;
    workspacePath?: string;
  }): Promise<OpenCodeFsEntry[]> {
    const params = new URLSearchParams();
    if (options?.path) params.set("path", options.path);
    if (options?.workspacePath) params.set("workspace", options.workspacePath);
    const qs = params.toString();
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/fs/list${qs ? `?${qs}` : ""}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listOpenCodeFiles failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { entries: OpenCodeFsEntry[] };
    return data.entries;
  }

  async readOpenCodeFile(path: string, workspacePath?: string): Promise<OpenCodeFileReadResult> {
    const params = new URLSearchParams({ path });
    if (workspacePath) params.set("workspace", workspacePath);
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/fs/read?${params.toString()}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`readOpenCodeFile failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as OpenCodeFileReadResult;
  }

  async writeOpenCodeFile(input: OpenCodeFsWriteRequest): Promise<OpenCodeFsWriteResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/opencode/fs/write`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`writeOpenCodeFile failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as OpenCodeFsWriteResult;
  }

  async runSessionCommand(
    sessionId: string,
    input: Partial<Omit<SessionCommandRequest, "name">> & { name: string },
  ): Promise<SessionCommandResponse> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/command`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw new Error(`runSessionCommand failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as SessionCommandResponse;
  }

  async activateSessionSkill(
    sessionId: string,
    input: Partial<Omit<SessionSkillRequest, "id">> & { id: string },
  ): Promise<SessionSkillResponse> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/skill`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw new Error(`activateSessionSkill failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as SessionSkillResponse;
  }

  async listForms(sessionId: string): Promise<FormRequest[]> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/forms`,
      {
        headers: this.headers(),
      },
    );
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
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/forms/${encodeURIComponent(formId)}/reply`,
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
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/forms/${encodeURIComponent(formId)}/cancel`,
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
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        headers: this.headers(),
      },
    );
    if (!res.ok) throw new Error(`getSession failed: ${res.status}`);
    return (await res.json()) as {
      session: Session;
      messages: Message[];
      activeStream?: ActiveStreamSnapshot | null;
      queuedTurns?: QueuedTurnSnapshot[];
    };
  }

  async renameSession(sessionId: string, title: string): Promise<Session> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({ title }),
      },
    );
    if (!res.ok) throw new Error(`renameSession failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { session: Session };
    return data.session;
  }

  async updateSessionWorkspace(sessionId: string, workspacePath: string): Promise<Session> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({ workspacePath }),
      },
    );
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
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: "DELETE",
        headers: this.headers(),
      },
    );
    if (!res.ok) throw new Error(`deleteSession failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { deleted: boolean; sessionId: string };
  }

  async switchMode(sessionId: string, input: SwitchModeRequest): Promise<Session> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/mode`,
      {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw new Error(`switchMode failed: ${res.status} ${await res.text()}`);
    const data = (await res.json()) as { session: Session };
    return data.session;
  }

  async sendMessage(sessionId: string, input: SendMessageRequest): Promise<{ accepted: boolean; messageId: string }> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(input),
      },
    );
    if (!res.ok) throw new Error(`sendMessage failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { accepted: boolean; messageId: string };
  }

  async abortSession(sessionId: string): Promise<{ aborted: boolean }> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/abort`,
      {
        method: "POST",
        headers: this.headers(),
      },
    );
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
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/truncate`,
      {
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
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/approvals/${encodeURIComponent(approvalId)}/decision`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(input),
      },
    );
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

  private async consumeWorkflowSSE(
    res: Response,
    onEvent?: (event: WorkflowStreamEventEnvelope) => void,
  ): Promise<WorkflowRunResult | null> {
    if (!res.body) return null;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let outcome: WorkflowRunResult | null = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";

        for (const block of blocks) {
          let eventName = "";
          const dataLines: string[] = [];
          for (const rawLine of block.split("\n")) {
            const line = rawLine.trimEnd();
            if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trim());
            }
          }
          if (dataLines.length === 0) continue;
          const rawData = dataLines.join("\n");
          try {
            const parsed = JSON.parse(rawData);
            if (eventName === "workflow-outcome") {
              outcome = parsed as WorkflowRunResult;
            } else if (onEvent) {
              onEvent(parsed as WorkflowStreamEventEnvelope);
            }
          } catch {
            // Ignore malformed SSE frame
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return outcome;
  }

  async streamWorkflow(
    workflowId: string,
    input: Record<string, unknown> = {},
    onEvent?: (event: WorkflowStreamEventEnvelope) => void,
    signal?: AbortSignal,
  ): Promise<WorkflowRunResult> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/workflows/${encodeURIComponent(workflowId)}/stream`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(input),
        signal,
      },
    );
    if (!res.ok) throw new Error(`streamWorkflow failed: ${res.status} ${await res.text()}`);
    const outcome = await this.consumeWorkflowSSE(res, onEvent);
    if (!outcome) {
      throw new Error("streamWorkflow ended without receiving workflow-outcome");
    }
    return outcome;
  }

  async resumeWorkflowStream(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
    onEvent?: (event: WorkflowStreamEventEnvelope) => void,
    signal?: AbortSignal,
  ): Promise<WorkflowRunResult> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/resume-stream`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ stepId, resumeData }),
        signal,
      },
    );
    if (!res.ok) throw new Error(`resumeWorkflowStream failed: ${res.status} ${await res.text()}`);
    const outcome = await this.consumeWorkflowSSE(res, onEvent);
    if (!outcome) {
      throw new Error("resumeWorkflowStream ended without receiving workflow-outcome");
    }
    return outcome;
  }

  async watchWorkflowRun(
    workflowId: string,
    runId: string,
    onEvent: (event: WorkflowStreamEventEnvelope) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/workflows/${encodeURIComponent(workflowId)}/runs/${encodeURIComponent(runId)}/watch`,
      {
        method: "GET",
        headers: this.headers(),
        signal,
      },
    );
    if (!res.ok) throw new Error(`watchWorkflowRun failed: ${res.status} ${await res.text()}`);
    await this.consumeWorkflowSSE(res, onEvent);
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
    extract?: {
      title?: boolean;
      summary?: boolean;
      keywords?: boolean;
      questions?: boolean;
      keywordsCount?: number;
      questionsCount?: number;
      modelTier?: ModelTier;
    };
    force?: boolean;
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
    extract?: {
      title?: boolean;
      summary?: boolean;
      keywords?: boolean;
      questions?: boolean;
      keywordsCount?: number;
      questionsCount?: number;
      modelTier?: ModelTier;
    };
    force?: boolean;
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
    mode?: "hybrid" | "graph";
    rerank?: boolean;
    rerankWeights?: { semantic?: number; vector?: number; position?: number };
    randomWalkSteps?: number;
    restartProb?: number;
    graphThreshold?: number;
    modelTier?: ModelTier;
  }): Promise<{
    query: string;
    mode?: "hybrid" | "graph";
    reranked?: boolean;
    count: number;
    results: RagSearchHit[];
  }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/query`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`queryRag failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as {
      query: string;
      mode?: "hybrid" | "graph";
      reranked?: boolean;
      count: number;
      results: RagSearchHit[];
    };
  }

  async getRagGraphStats(): Promise<{
    nodeCount: number;
    edgeCount: number;
    dimension: number;
    threshold: number;
    dirty: boolean;
    builtAt: string | null;
  }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/graph`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getRagGraphStats failed: ${res.status}`);
    return (await res.json()) as {
      nodeCount: number;
      edgeCount: number;
      dimension: number;
      threshold: number;
      dirty: boolean;
      builtAt: string | null;
    };
  }

  async rebuildRagGraph(options?: {
    threshold?: number;
    maxNodes?: number;
    sourcePrefix?: string;
  }): Promise<{
    nodeCount: number;
    edgeCount: number;
    dimension: number;
    threshold: number;
    dirty: boolean;
    builtAt: string | null;
  }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/rag/graph/rebuild`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(options ?? {}),
    });
    if (!res.ok) throw new Error(`rebuildRagGraph failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as {
      nodeCount: number;
      edgeCount: number;
      dimension: number;
      threshold: number;
      dirty: boolean;
      builtAt: string | null;
    };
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

  async streamNetworkTask(
    input: { task: string; modelTier?: string },
    onEvent?: (event: AgentNetworkStreamEvent) => void,
    signal?: AbortSignal,
  ): Promise<AgentNetworkRunResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/network/stream`, {
      method: "POST",
      headers: {
        ...this.headers(),
        Accept: "text/event-stream",
      },
      body: JSON.stringify(input),
      signal,
    });
    if (!res.ok) throw new Error(`streamNetworkTask failed: ${res.status} ${await res.text()}`);
    if (!res.body) {
      throw new Error("streamNetworkTask received empty response body");
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalResult: AgentNetworkRunResult | null = null;
    let streamError: string | null = null;

    const processBlock = (block: string) => {
      const dataLines: string[] = [];
      for (const rawLine of block.split("\n")) {
        const line = rawLine.trimEnd();
        if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      if (dataLines.length === 0) return;
      try {
        const event = JSON.parse(dataLines.join("\n")) as AgentNetworkStreamEvent;
        onEvent?.(event);
        if (event.type === "network-result" && event.result) {
          finalResult = event.result;
        } else if (event.type === "network-error") {
          streamError = event.error ?? "Agent network stream failed";
        }
      } catch {
        // Ignore malformed SSE frame
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) {
          processBlock(block);
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, "\n");
      if (buffer.trim()) {
        processBlock(buffer);
      }
    } finally {
      reader.releaseLock();
    }

    if (streamError) {
      throw new Error(streamError);
    }
    if (!finalResult) {
      throw new Error("streamNetworkTask ended without receiving network-result");
    }
    return finalResult;
  }

  async getEvalsSummary(limit = 30): Promise<EvalSummary> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/evals?limit=${limit}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getEvalsSummary failed: ${res.status}`);
    return (await res.json()) as EvalSummary;
  }

  async listEvalMetrics(): Promise<{ metrics: EvalMetricInfo[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/evals/metrics`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`listEvalMetrics failed: ${res.status}`);
    return (await res.json()) as { metrics: EvalMetricInfo[] };
  }

  async runEval(input: EvalsRunRequest): Promise<{ evaluation: EvalRunRecord }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/evals/run`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`runEval failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { evaluation: EvalRunRecord };
  }

  async runEvalBatch(input: EvalsBatchRequest): Promise<EvalBatchResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/evals/batch`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
    });
    if (!res.ok) throw new Error(`runEvalBatch failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as EvalBatchResult;
  }

  async getTelemetryTraces(limit = 50): Promise<{ summary: TelemetrySummary; spans: TelemetrySpanRecord[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/telemetry/traces?limit=${limit}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getTelemetryTraces failed: ${res.status}`);
    return (await res.json()) as { summary: TelemetrySummary; spans: TelemetrySpanRecord[] };
  }

  /**
   * Catalog of agent-server log files (manual-start combined log plus the
   * launchd stdout/stderr pair) under ~/Library/Logs/matrix-agent.
   */
  async getLogsCatalog(): Promise<LogsCatalog> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/logs`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getLogsCatalog failed: ${res.status}`);
    return (await res.json()) as LogsCatalog;
  }

  /**
   * Tail of one agent-server log stream (server caps the window: at most
   * 5000 lines, at least 50).
   */
  async getLogTail(stream: LogStreamSummary["id"], lines = 500): Promise<LogTailResponse> {
    const res = await this.fetchImpl(
      `${this.baseUrl}/api/v1/logs/tail?stream=${stream}&lines=${lines}`,
      { headers: this.headers() },
    );
    if (!res.ok) throw new Error(`getLogTail failed: ${res.status}`);
    return (await res.json()) as LogTailResponse;
  }

  // ---------------------------------------------------------------------------
  // Mastra Voice (@mastra/core/voice — STT / TTS / Realtime Stream)
  // ---------------------------------------------------------------------------

  async getVoiceStatus(): Promise<VoiceStatus> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/voice/status`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getVoiceStatus failed: ${res.status}`);
    return (await res.json()) as VoiceStatus;
  }

  async getVoiceSpeakers(): Promise<{ defaultSpeaker: string; speakers: VoiceSpeaker[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/voice/speakers`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getVoiceSpeakers failed: ${res.status}`);
    return (await res.json()) as { defaultSpeaker: string; speakers: VoiceSpeaker[] };
  }

  async transcribeAudio(
    audio: Blob | ArrayBuffer | Uint8Array,
    options?: {
      filename?: string;
      mimeType?: string;
      language?: string;
      prompt?: string;
    },
  ): Promise<VoiceSttResult> {
    const filename = options?.filename ?? "recording.webm";
    const mimeType = options?.mimeType ?? (audio instanceof Blob && audio.type ? audio.type : "audio/webm");
    const blob =
      audio instanceof Blob
        ? audio
        : new Blob([audio instanceof Uint8Array ? new Uint8Array(audio) : audio], { type: mimeType });

    const form = new FormData();
    form.append("audio", blob, filename);
    if (options?.language) form.append("language", options.language);
    if (options?.prompt) form.append("prompt", options.prompt);

    const headers: Record<string, string> = {};
    if (this.authToken) headers["Authorization"] = `Bearer ${this.authToken}`;

    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/voice/stt`, {
      method: "POST",
      headers,
      body: form,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `transcribeAudio failed: ${res.status}`);
    }
    return (await res.json()) as VoiceSttResult;
  }

  async synthesizeSpeech(
    input: VoiceTtsRequest,
    signal?: AbortSignal,
  ): Promise<{ blob: Blob; contentType: string; provider: string; speaker: string }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/voice/tts`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(input),
      signal,
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(body?.error ?? `synthesizeSpeech failed: ${res.status}`);
    }
    const contentType = res.headers.get("content-type") ?? "audio/wav";
    const provider = res.headers.get("x-voice-provider") ?? "unknown";
    const speaker = decodeURIComponent(res.headers.get("x-voice-speaker") ?? input.speaker ?? "");
    const blob = await res.blob();
    return { blob, contentType, provider, speaker };
  }

  /**
   * Builds the authenticated WebSocket URL for `/api/v1/voice/realtime`.
   */
  getVoiceRealtimeUrl(params?: {
    sessionId?: string;
    speaker?: string;
    language?: string;
    modelTier?: "local" | "cloud-fast" | "cloud-reasoning";
    sampleRate?: number;
  }): string {
    const wsBase = this.baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
    const url = new URL(`${wsBase}/api/v1/voice/realtime`);
    if (this.authToken) url.searchParams.set("token", this.authToken);
    if (params?.sessionId) url.searchParams.set("sessionId", params.sessionId);
    if (params?.speaker) url.searchParams.set("speaker", params.speaker);
    if (params?.language) url.searchParams.set("language", params.language);
    if (params?.modelTier) url.searchParams.set("modelTier", params.modelTier);
    if (params?.sampleRate) url.searchParams.set("sampleRate", String(params.sampleRate));
    return url.toString();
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
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const setState = (state: ConnectionState) => handlers.onStateChange?.(state);

    const connect = async () => {
      if (closed) return;
      reconnectTimer = null;
      setState(attempt === 0 ? "connecting" : "reconnecting");
      controller = new AbortController();

      const endpoint = sessionId
        ? `${this.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}/events`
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
          buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, "\n");

          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";

          for (const frame of frames) {
            const dataLines: string[] = [];
            for (const line of frame.split("\n")) {
              if (line.startsWith("id:")) {
                lastEventId = line.slice(3).trim();
              } else if (line.startsWith("data:")) {
                const raw = line.slice(5);
                dataLines.push(raw.startsWith(" ") ? raw.slice(1) : raw);
              }
            }
            if (dataLines.length === 0) continue;
            const dataPayload = dataLines.join("\n");
            try {
              const parsed = OmniSSEEventSchema.parse(JSON.parse(dataPayload));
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
        reconnectTimer = setTimeout(connect, delay);
      }
    };

    void connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      controller?.abort();
      setState("closed");
    };
  }
}
