import { randomUUID } from "node:crypto";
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

const A2A_ERR_INVALID_REQUEST = -32600;
const A2A_ERR_METHOD_NOT_FOUND = -32601;
const A2A_ERR_INVALID_PARAMS = -32602;
const A2A_ERR_INTERNAL_ERROR = -32603;
const A2A_ERR_TASK_NOT_FOUND = -32001;
const A2A_ERR_TASK_NOT_CANCELABLE = -32002;
import type { CoreConfig } from "@matrix-agent/core-infra";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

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
  telemetry?: MatrixTelemetry;
}

interface JsonRpcRequestPayload {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const MAX_STORED_TASKS = 500;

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

function extractTextFromA2AMessage(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const msg = message as { parts?: unknown[] };
  if (!Array.isArray(msg.parts)) return "";
  const chunks: string[] = [];
  for (const part of msg.parts) {
    if (!part || typeof part !== "object") continue;
    const p = part as Record<string, unknown>;
    if (p.kind === "text" && typeof p.text === "string") {
      chunks.push(p.text);
    } else if (p.type === "text" && typeof p.text === "string") {
      chunks.push(p.text);
    } else if (p.kind === "data" && p.data !== undefined) {
      chunks.push(JSON.stringify(p.data));
    }
  }
  return chunks.join("\n").trim();
}

function makeRpcSuccess(id: string | number | null, result: unknown): JSONRPCResponse {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    result,
  } as JSONRPCResponse;
}

function makeRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JSONRPCResponse {
  return {
    jsonrpc: "2.0",
    id: id ?? null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  } as JSONRPCResponse;
}

/**
 * Agent-to-Agent (A2A) Protocol Hub powered by `@mastra/core/a2a`:
 *
 * - **Server**: Exposes standard A2A Agent Cards (`/.well-known/agent.json` &
 *   `/api/v1/a2a/:agentId/.well-known/agent.json`) and JSON-RPC 2.0 endpoints
 *   (`message/send`, `message/stream`, `tasks/get`, `tasks/cancel`) backed by
 *   Mastra's registered agents and an in-memory A2A task store.
 * - **Client**: Wraps `@mastra/core/a2a`'s `A2AAgent` to register, discover
 *   (`getAgentCard()`), invoke (`generate()`), and stream (`stream()`) remote
 *   A2A-compatible agents.
 */
export class MatrixA2AHub {
  private readonly mastra: Mastra;
  private readonly config: CoreConfig;
  private readonly telemetry?: MatrixTelemetry;
  private readonly tasks = new Map<string, Task>();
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
    this.telemetry = deps.telemetry;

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
   * Lists all locally registered Mastra agents exposed via A2A.
   */
  listExposedAgents(): Array<{ id: string; name: string; cardUrl: string; rpcUrl: string }> {
    const baseUrl = this.getBaseUrl();
    const agents = this.mastra.listAgents() ?? {};
    return Object.entries(agents).map(([key, agent]) => ({
      id: key,
      name: agent.name ?? key,
      cardUrl: `${baseUrl}/api/v1/a2a/${encodeURIComponent(key)}/.well-known/agent.json`,
      rpcUrl: `${baseUrl}/api/v1/a2a/${encodeURIComponent(key)}`,
    }));
  }

  /**
   * Builds an A2A v0.3 `AgentCard` for a specific local Mastra agent (or the
   * default `matrixChat` / first registered agent for the root `/.well-known/agent.json`).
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
    const rpcUrl = `${baseUrl}/api/v1/a2a/${encodeURIComponent(key)}`;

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

  private saveTask(task: Task): void {
    this.tasks.set(task.id, task);
    while (this.tasks.size > MAX_STORED_TASKS) {
      const oldest = this.tasks.keys().next().value;
      if (!oldest) break;
      this.tasks.delete(oldest);
    }
  }

  getTask(taskId: string): Task | null {
    return this.tasks.get(taskId) ?? null;
  }

  listTasks(limit = 50): Task[] {
    return Array.from(this.tasks.values()).slice(-Math.max(1, limit)).reverse();
  }

  /**
   * Handles a standard A2A JSON-RPC 2.0 request (`message/send`, `tasks/get`,
   * `tasks/cancel`, `agent/getAuthenticatedExtendedCard`).
   */
  async handleJsonRpc(
    agentId: string,
    payload: unknown,
  ): Promise<JSONRPCResponse> {
    if (!payload || typeof payload !== "object") {
      return makeRpcError(null, A2A_ERR_INVALID_REQUEST, "Invalid JSON-RPC request payload.");
    }

    const req = payload as JsonRpcRequestPayload;
    const rpcId = req.id ?? null;

    if (req.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return makeRpcError(
        rpcId,
        A2A_ERR_INVALID_REQUEST,
        "Expected JSON-RPC 2.0 request with string method.",
      );
    }

    const resolved = this.resolveLocalAgent(agentId);
    if (!resolved) {
      return makeRpcError(
        rpcId,
        A2A_ERR_INVALID_PARAMS,
        `Agent "${agentId}" is not registered on this A2A server.`,
      );
    }

    const params = req.params ?? {};

    switch (req.method) {
      case "message/send":
      case "tasks/send": {
        const message = params.message as Message | undefined;
        const text = extractTextFromA2AMessage(message);
        if (!text) {
          return makeRpcError(
            rpcId,
            A2A_ERR_INVALID_PARAMS,
            "message/send requires params.message with at least one text or data part.",
          );
        }

        const taskId =
          typeof params.id === "string" && params.id.trim()
            ? params.id.trim()
            : typeof message?.taskId === "string" && message.taskId.trim()
              ? message.taskId.trim()
              : randomUUID();
        const contextId =
          typeof message?.contextId === "string" && message.contextId.trim()
            ? message.contextId.trim()
            : randomUUID();

        const userMsg: Message = {
          kind: "message",
          messageId: message?.messageId || randomUUID(),
          role: "user",
          parts: message?.parts ?? [{ kind: "text", text }],
          taskId,
          contextId,
        };

        const workingTask: Task = {
          kind: "task",
          id: taskId,
          contextId,
          status: {
            state: "working",
            timestamp: new Date().toISOString(),
          },
          history: [userMsg],
          artifacts: [],
        };
        this.saveTask(workingTask);

        try {
          const generated = await resolved.agent.generate(text);
          const replyText = generated.text ?? "";
          const agentMsg: Message = {
            kind: "message",
            messageId: randomUUID(),
            role: "agent",
            parts: [{ kind: "text", text: replyText }],
            taskId,
            contextId,
          };
          const completedTask: Task = {
            kind: "task",
            id: taskId,
            contextId,
            status: {
              state: "completed",
              message: agentMsg,
              timestamp: new Date().toISOString(),
            },
            history: [userMsg, agentMsg],
            artifacts: [
              {
                artifactId: `artifact-${taskId}`,
                name: "response",
                parts: [{ kind: "text", text: replyText }],
              },
            ],
          };
          this.saveTask(completedTask);

          if (this.telemetry) {
            await this.telemetry.withSpan(
              "mastra.a2a.server.message_send",
              { agentId: resolved.key, taskId, replyLength: replyText.length },
              async () => {},
            );
          }

          return makeRpcSuccess(rpcId, completedTask);
        } catch (err) {
          const errorMsg = err instanceof Error ? err.message : String(err);
          const failedTask: Task = {
            ...workingTask,
            status: {
              state: "failed",
              message: {
                kind: "message",
                messageId: randomUUID(),
                role: "agent",
                parts: [{ kind: "text", text: errorMsg }],
                taskId,
                contextId,
              },
              timestamp: new Date().toISOString(),
            },
          };
          this.saveTask(failedTask);
          return makeRpcError(rpcId, A2A_ERR_INTERNAL_ERROR, errorMsg, { taskId });
        }
      }

      case "tasks/get": {
        const taskId = typeof params.id === "string" ? params.id : "";
        if (!taskId) {
          return makeRpcError(rpcId, A2A_ERR_INVALID_PARAMS, "tasks/get requires params.id");
        }
        const task = this.tasks.get(taskId);
        if (!task) {
          return makeRpcError(rpcId, A2A_ERR_TASK_NOT_FOUND, `Task "${taskId}" not found.`);
        }
        return makeRpcSuccess(rpcId, task);
      }

      case "tasks/cancel": {
        const taskId = typeof params.id === "string" ? params.id : "";
        if (!taskId) {
          return makeRpcError(rpcId, A2A_ERR_INVALID_PARAMS, "tasks/cancel requires params.id");
        }
        const task = this.tasks.get(taskId);
        if (!task) {
          return makeRpcError(rpcId, A2A_ERR_TASK_NOT_FOUND, `Task "${taskId}" not found.`);
        }
        if (task.status.state === "completed" || task.status.state === "failed") {
          return makeRpcError(
            rpcId,
            A2A_ERR_TASK_NOT_CANCELABLE,
            `Task "${taskId}" is already in terminal state "${task.status.state}".`,
          );
        }
        const cancelled: Task = {
          ...task,
          status: {
            state: "canceled",
            timestamp: new Date().toISOString(),
          },
        };
        this.saveTask(cancelled);
        return makeRpcSuccess(rpcId, cancelled);
      }

      case "agent/getAuthenticatedExtendedCard": {
        const card = this.buildAgentCard(resolved.key);
        return makeRpcSuccess(rpcId, card);
      }

      default:
        return makeRpcError(
          rpcId,
          A2A_ERR_METHOD_NOT_FOUND,
          `Unsupported A2A JSON-RPC method: ${req.method}`,
        );
    }
  }

  /**
   * Streams an A2A `message/stream` execution as JSON-RPC 2.0 status/artifact
   * update events (for SSE delivery).
   */
  async *streamMessage(
    agentId: string,
    params: { id?: string | number | null; message?: Message; taskId?: string },
  ): AsyncGenerator<JSONRPCResponse, void, unknown> {
    const rpcId = params.id ?? null;
    const resolved = this.resolveLocalAgent(agentId);
    if (!resolved) {
      yield makeRpcError(rpcId, A2A_ERR_INVALID_PARAMS, `Agent "${agentId}" not found.`);
      return;
    }

    const text = extractTextFromA2AMessage(params.message);
    if (!text) {
      yield makeRpcError(
        rpcId,
        A2A_ERR_INVALID_PARAMS,
        "message/stream requires a message with text or data parts.",
      );
      return;
    }

    const taskId = params.taskId || params.message?.taskId || randomUUID();
    const contextId = params.message?.contextId || randomUUID();

    yield makeRpcSuccess(rpcId, {
      kind: "status-update",
      taskId,
      contextId,
      status: { state: "working", timestamp: new Date().toISOString() },
      final: false,
    });

    try {
      const streamResult = await resolved.agent.stream(text);
      let fullText = "";
      for await (const delta of streamResult.textStream) {
        if (!delta) continue;
        fullText += delta;
        yield makeRpcSuccess(rpcId, {
          kind: "artifact-update",
          taskId,
          contextId,
          artifact: {
            artifactId: `artifact-${taskId}`,
            name: "response",
            parts: [{ kind: "text", text: delta }],
          },
          append: true,
          lastChunk: false,
        });
      }

      const completedTask: Task = {
        kind: "task",
        id: taskId,
        contextId,
        status: {
          state: "completed",
          message: {
            kind: "message",
            messageId: randomUUID(),
            role: "agent",
            parts: [{ kind: "text", text: fullText }],
            taskId,
            contextId,
          },
          timestamp: new Date().toISOString(),
        },
        artifacts: [
          {
            artifactId: `artifact-${taskId}`,
            name: "response",
            parts: [{ kind: "text", text: fullText }],
          },
        ],
      };
      this.saveTask(completedTask);

      yield makeRpcSuccess(rpcId, {
        kind: "status-update",
        taskId,
        contextId,
        status: completedTask.status,
        final: true,
      });
    } catch (err) {
      yield makeRpcError(
        rpcId,
        A2A_ERR_INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    }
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
    const result = await entry.agent.generate(prompt);
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.a2a.client.generate",
        { peerId, peerUrl: entry.config.url },
        async () => {},
      );
    }
    return result;
  }

  getStatus() {
    return {
      engine: "@mastra/core/a2a",
      enabled: this.config.A2A_ENABLED,
      baseUrl: this.getBaseUrl(),
      exposedAgents: this.listExposedAgents(),
      peers: this.listPeers(),
      storedTasks: this.tasks.size,
    };
  }
}
