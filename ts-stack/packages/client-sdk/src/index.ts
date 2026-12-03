import {
  type ApprovalDecisionRequest,
  type ApprovalRequest,
  type CreateSessionRequest,
  type Message,
  type OmniSSEEvent,
  OmniSSEEventSchema,
  type SendMessageRequest,
  type Session,
  type SwitchModeRequest,
} from "@matrix-agent/shared-types";

export type ConnectionState = "idle" | "connecting" | "connected" | "reconnecting" | "closed";

export interface HealthStatus {
  status: "ok" | "degraded";
  timestamp: string;
  services: {
    postgres: { ok: boolean; error?: string };
    mlxLocal: { ok: boolean; latencyMs: number; error?: string };
    opencodeV2?: { ok: boolean; version?: string; error?: string };
    cloudGateway?: { configured: boolean; baseUrl: string; model: string };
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

  async getSession(sessionId: string): Promise<{ session: Session; messages: Message[] }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}`, {
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`getSession failed: ${res.status}`);
    return (await res.json()) as { session: Session; messages: Message[] };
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

  async truncateSession(
    sessionId: string,
    keepCount: number,
  ): Promise<{ deletedCount: number; remainingCount: number }> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/sessions/${sessionId}/truncate`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ keepCount }),
    });
    if (!res.ok) throw new Error(`truncateSession failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { deletedCount: number; remainingCount: number };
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
