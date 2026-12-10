import type { Mastra } from "@mastra/core";
import {
  A2AAgent,
  type A2AAgentOptions,
  type AgentCard,
  type JSONRPCResponse,
  type Message,
  type Part,
  type Task,
  type TaskState,
} from "@mastra/core/a2a";
import type { CoreConfig } from "@matrix-agent/core-infra";

export {
  A2AAgent,
  type A2AAgentOptions,
  type AgentCard,
  type JSONRPCResponse,
  type Message,
  type Part,
  type Task,
  type TaskState,
};

export interface A2APeerConfig {
  id: string;
  name?: string;
  url: string;
  protocolVersion?: "0.3" | "1.0";
  headers?: Record<string, string>;
}

export interface A2APeerSummary {
  id: string;
  name: string;
  url: string;
  protocolVersion: "0.3" | "1.0";
  registeredAt: string;
  lastCard?: AgentCard;
}

export interface MatrixA2AHubDeps {
  mastra: Mastra;
  config: CoreConfig;
}

/**
 * Parses `A2A_PEERS_JSON` (JSON array or `{ [id]: config }` map) into normalized
 * `A2APeerConfig[]`.
 */
export function parseA2APeersEnv(raw?: string): A2APeerConfig[] {
  if (!raw || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const results: A2APeerConfig[] = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === "object") {
        const rec = item as Record<string, unknown>;
        if (typeof rec.id === "string" && typeof rec.url === "string") {
          results.push({
            id: rec.id.trim(),
            name: typeof rec.name === "string" ? rec.name.trim() : undefined,
            url: rec.url.trim(),
            protocolVersion: rec.protocolVersion === "1.0" ? "1.0" : "0.3",
            headers:
              rec.headers && typeof rec.headers === "object"
                ? (rec.headers as Record<string, string>)
                : undefined,
          });
        }
      }
    }
  } else if (parsed && typeof parsed === "object") {
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value && typeof value === "object") {
        const rec = value as Record<string, unknown>;
        if (typeof rec.url === "string") {
          results.push({
            id: id.trim(),
            name: typeof rec.name === "string" ? rec.name.trim() : undefined,
            url: rec.url.trim(),
            protocolVersion: rec.protocolVersion === "1.0" ? "1.0" : "0.3",
            headers:
              rec.headers && typeof rec.headers === "object"
                ? (rec.headers as Record<string, string>)
                : undefined,
          });
        }
      }
    }
  }
  return results;
}

/**
 * Agent-to-Agent (A2A) Protocol Hub powered by `@mastra/core/a2a`:
 *
 * - **Server**: Per-agent A2A cards and JSON-RPC 2.0 endpoints are served natively
 *   by `@mastra/hono` `MastraServer` at `{MASTRA_API_PREFIX}/.well-known/:agentId/agent-card.json`
 *   and `{MASTRA_API_PREFIX}/a2a/:agentId`. This hub provides root `/.well-known/agent-card.json`
 *   card discovery and lists locally exposed agents.
 * - **Client**: Wraps `@mastra/core/a2a`'s `A2AAgent` to register, discover
 *   (`getAgentCard()`), and invoke (`generate()`) remote A2A-compatible agents.
 */
export class MatrixA2AHub {
  private readonly mastra: Mastra;
  private readonly config: CoreConfig;
  private readonly peers = new Map<
    string,
    {
      config: A2APeerConfig;
      agent: A2AAgent;
      registeredAt: string;
      lastCard?: AgentCard;
    }
  >();

  constructor(deps: MatrixA2AHubDeps) {
    this.mastra = deps.mastra;
    this.config = deps.config;

    for (const peer of parseA2APeersEnv(deps.config.A2A_PEERS_JSON)) {
      this.registerPeer(peer);
    }
  }

  getBaseUrl(): string {
    if (this.config.A2A_BASE_URL) {
      return this.config.A2A_BASE_URL.replace(/\/+$/, "");
    }
    return `http://${this.config.OMNI_HOST}:${this.config.OMNI_PORT}`;
  }

  /**
   * Resolves a registered Mastra agent by key or `agent.id`.
   */
  private resolveLocalAgent(agentId: string) {
    const agents = this.mastra.listAgents() ?? {};
    if (agents[agentId]) return { key: agentId, agent: agents[agentId] };
    for (const [key, agent] of Object.entries(agents)) {
      if (agent.id === agentId || agent.name === agentId) {
        return { key, agent };
      }
    }
    return null;
  }

  /**
   * Lists all locally registered Mastra agents exposed via `@mastra/hono` A2A endpoints.
   */
  listExposedAgents(): Array<{ id: string; name: string; cardUrl: string; rpcUrl: string }> {
    const baseUrl = this.getBaseUrl();
    const agents = this.mastra.listAgents() ?? {};
    return Object.entries(agents).map(([key, agent]) => ({
      id: key,
      name: agent.name ?? key,
      cardUrl: `${baseUrl}${this.config.MASTRA_API_PREFIX}/.well-known/${encodeURIComponent(key)}/agent-card.json`,
      rpcUrl: `${baseUrl}${this.config.MASTRA_API_PREFIX}/a2a/${encodeURIComponent(key)}`,
    }));
  }

  /**
   * Builds an A2A v0.3 `AgentCard` for a specific local Mastra agent (or the
   * default `matrixChat` / first registered agent for the root `/.well-known/agent-card.json`).
   */
  buildAgentCard(agentId?: string): AgentCard | null {
    const agents = this.mastra.listAgents() ?? {};
    const targetId =
      agentId ?? (agents.matrixChat ? "matrixChat" : Object.keys(agents)[0]);
    if (!targetId) return null;

    const resolved = this.resolveLocalAgent(targetId);
    if (!resolved) return null;

    const { key, agent } = resolved;
    const baseUrl = this.getBaseUrl();
    const rpcUrl = `${baseUrl}${this.config.MASTRA_API_PREFIX}/a2a/${encodeURIComponent(key)}`;

    return {
      name: agent.name || key,
      description:
        agent.getDescription?.() || `Matrix Agent "${key}" exposed via Mastra A2A protocol.`,
      url: rpcUrl,
      protocolVersion: "0.3.0",
      version: "0.1.0",
      provider: {
        organization: "Matrix AI",
        url: baseUrl,
      },
      capabilities: {
        streaming: true,
        pushNotifications: false,
        stateTransitionHistory: true,
      },
      defaultInputModes: ["text/plain", "application/json"],
      defaultOutputModes: ["text/plain", "application/json"],
      skills: [
        {
          id: `${key}-chat`,
          name: `${agent.name || key} Conversation`,
          description:
            agent.getDescription?.() ||
            `Send prompts and tasks to Matrix Agent "${key}".`,
          tags: ["mastra", "matrix", "a2a", key],
          inputModes: ["text/plain"],
          outputModes: ["text/plain"],
        },
      ],
    };
  }

  // ---------------------------------------------------------------------------
  // A2A Client (`@mastra/core/a2a` `A2AAgent`)
  // ---------------------------------------------------------------------------

  /**
   * Registers a remote A2A peer agent backed by `@mastra/core/a2a`'s `A2AAgent`.
   */
  registerPeer(peerConfig: A2APeerConfig): A2APeerSummary {
    const agent = new A2AAgent({
      id: peerConfig.id,
      name: peerConfig.name ?? peerConfig.id,
      url: peerConfig.url,
      protocolVersion: peerConfig.protocolVersion ?? "0.3",
      ...(peerConfig.headers ? { headers: peerConfig.headers } : {}),
    });
    agent.__registerMastra(this.mastra);

    const entry = {
      config: {
        ...peerConfig,
        protocolVersion: peerConfig.protocolVersion ?? ("0.3" as const),
      },
      agent,
      registeredAt: new Date().toISOString(),
    };
    this.peers.set(peerConfig.id, entry);

    return {
      id: entry.config.id,
      name: entry.config.name ?? entry.config.id,
      url: entry.config.url,
      protocolVersion: entry.config.protocolVersion,
      registeredAt: entry.registeredAt,
    };
  }

  unregisterPeer(peerId: string): boolean {
    return this.peers.delete(peerId);
  }

  getPeerAgent(peerId: string): A2AAgent | null {
    return this.peers.get(peerId)?.agent ?? null;
  }

  listPeers(): A2APeerSummary[] {
    return Array.from(this.peers.values()).map((entry) => ({
      id: entry.config.id,
      name: entry.config.name ?? entry.config.id,
      url: entry.config.url,
      protocolVersion: entry.config.protocolVersion ?? "0.3",
      registeredAt: entry.registeredAt,
      lastCard: entry.lastCard,
    }));
  }

  async discoverPeerCard(peerId: string, forceRefresh = false): Promise<AgentCard> {
    const entry = this.peers.get(peerId);
    if (!entry) {
      throw new Error(`Unknown A2A peer: "${peerId}"`);
    }
    const card = await entry.agent.getAgentCard({ forceRefresh });
    entry.lastCard = card;
    return card;
  }

  async sendToPeer(peerId: string, prompt: string) {
    const entry = this.peers.get(peerId);
    if (!entry) {
      throw new Error(`Unknown A2A peer: "${peerId}"`);
    }
    return entry.agent.generate(prompt);
  }

  /**
   * Streams a response from a registered A2A peer agent via `A2AAgent.stream()`.
   */
  async streamToPeer(peerId: string, prompt: string) {
    const entry = this.peers.get(peerId);
    if (!entry) {
      throw new Error(`Unknown A2A peer: "${peerId}"`);
    }
    return entry.agent.stream(prompt);
  }

  private async rpcCallPeer(
    peerId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const entry = this.peers.get(peerId);
    if (!entry) {
      throw new Error(`Unknown A2A peer: "${peerId}"`);
    }
    const res = await fetch(entry.config.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(entry.config.headers ?? {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: crypto.randomUUID(),
        method,
        params,
      }),
    });
    if (!res.ok) {
      throw new Error(`A2A peer "${peerId}" RPC ${method} failed (${res.status})`);
    }
    const payload = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (payload.error) {
      throw new Error(payload.error.message ?? `A2A RPC ${method} returned error`);
    }
    return payload.result;
  }

  /** Fetches the status/artifacts of an A2A task from a peer via JSON-RPC `tasks/get`. */
  async getPeerTask(peerId: string, taskId: string): Promise<unknown> {
    return this.rpcCallPeer(peerId, "tasks/get", { id: taskId });
  }

  /** Cancels an active A2A task on a peer via JSON-RPC `tasks/cancel`. */
  async cancelPeerTask(peerId: string, taskId: string): Promise<unknown> {
    return this.rpcCallPeer(peerId, "tasks/cancel", { id: taskId });
  }

  getStatus() {
    return {
      engine: "@mastra/core/a2a",
      enabled: this.config.A2A_ENABLED,
      baseUrl: this.getBaseUrl(),
      exposedAgents: this.listExposedAgents(),
      peers: this.listPeers(),
    };
  }
}
