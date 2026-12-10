import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import type { Mastra } from "@mastra/core";
import {
  AgentChannels,
  ChatChannelProcessor,
  createChannelReplyTool,
  createChannelTools,
  formatToolApproval,
  MastraStateAdapter,
  type ChannelConnectResult,
  type ChannelInstallationInfo,
  type ChannelPlatformInfo,
  type ChannelProvider,
} from "@mastra/core/channels";
import type { ApiRoute } from "@mastra/core/server";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export {
  AgentChannels,
  ChatChannelProcessor,
  MastraStateAdapter,
  createChannelReplyTool,
  createChannelTools,
  formatToolApproval,
  type ChannelProvider,
  type ChannelPlatformInfo,
  type ChannelInstallationInfo,
  type ChannelConnectResult,
};

export interface ChannelDispatchMessage {
  channelId: string;
  agentId: string;
  threadId: string;
  userId?: string;
  text: string;
  metadata?: Record<string, unknown>;
}

export interface ChannelDispatchResult {
  messageId: string;
  channelId: string;
  agentId: string;
  threadId: string;
  replyText: string;
  timestamp: string;
}

/**
 * Built-in local/webhook `ChannelProvider` implementing `@mastra/core/channels`'s
 * `ChannelProvider` contract so `new Mastra({ channels: { webhook: provider } })`
 * has an active, self-contained channel ready for external webhooks, mobile/desktop
 * bridges, or custom messaging adapters without requiring third-party credentials.
 */
export class MatrixWebhookChannelProvider implements ChannelProvider {
  readonly id = "matrix-webhook";
  private mastra?: Mastra;
  private readonly installations = new Map<string, ChannelInstallationInfo>();
  private configured = true;

  __attach(mastra: Mastra): void {
    this.mastra = mastra;
  }

  async initialize(): Promise<void> {
    // Ready immediately; installations are managed in-memory / via storage.
  }

  configure(credentials: Record<string, unknown> | null): void {
    this.configured = credentials !== null;
  }

  getInfo(): ChannelPlatformInfo {
    return {
      id: this.id,
      name: "Matrix Webhook Channel",
      isConfigured: this.configured,
    };
  }

  async connect(agentId: string, options?: Record<string, unknown>): Promise<ChannelConnectResult> {
    const id = `${this.id}:${agentId}`;
    const info: ChannelInstallationInfo = {
      id,
      agentId,
      platform: this.id,
      displayName: typeof options?.name === "string" ? options.name : `webhook:${agentId}`,
      status: "active",
      installedAt: new Date(),
    };
    this.installations.set(agentId, info);
    return {
      type: "immediate",
      installationId: id,
    };
  }

  async disconnect(agentId: string): Promise<void> {
    this.installations.delete(agentId);
  }

  async listInstallations(): Promise<ChannelInstallationInfo[]> {
    return Array.from(this.installations.values());
  }

  getRoutes(): ApiRoute[] {
    return [
      {
        path: `/channels/${this.id}/status`,
        method: "GET",
        handler: async (c: Context) => {
          return c.json({
            provider: this.getInfo(),
            installations: await this.listInstallations(),
          });
        },
      } as ApiRoute,
      {
        path: `/channels/${this.id}/webhook/:agentId`,
        method: "POST",
        handler: async (c: Context) => {
          const agentId = c.req.param("agentId") ?? "";
          if (!agentId) {
            return c.json({ error: "Missing agentId path parameter" }, 400);
          }
          const body = (await c.req.json().catch(() => ({}))) as {
            text?: string;
            threadId?: string;
            userId?: string;
          };
          if (!body.text || typeof body.text !== "string") {
            return c.json({ error: "Missing required field: text" }, 400);
          }
          if (!this.mastra) {
            return c.json({ error: "Mastra instance not attached" }, 503);
          }
          const agent = this.mastra.getAgentById(agentId) ?? this.mastra.getAgent(agentId);
          if (!agent) {
            return c.json({ error: `Agent "${agentId}" not found` }, 404);
          }
          const generated = await agent.generate(body.text);
          return c.json({
            messageId: randomUUID(),
            channelId: this.id,
            agentId,
            threadId: body.threadId ?? `channel:${this.id}:${agentId}`,
            replyText: generated.text ?? "",
            timestamp: new Date().toISOString(),
          });
        },
      } as ApiRoute,
    ];
  }
}

export interface MatrixChannelsEngineDeps {
  mastra: Mastra;
  defaultProvider: MatrixWebhookChannelProvider;
  telemetry?: MatrixTelemetry;
}

/**
 * Channels Engine wrapping Mastra's `@mastra/core/channels` (`ChannelProvider`,
 * `MastraStateAdapter`, `AgentChannels`, `formatToolApproval`).
 */
export class MatrixChannelsEngine {
  private readonly mastra: Mastra;
  private readonly defaultProvider: MatrixWebhookChannelProvider;
  private readonly stateAdapter?: MastraStateAdapter;
  private readonly telemetry?: MatrixTelemetry;
  private readonly recentDispatches: ChannelDispatchResult[] = [];

  constructor(deps: MatrixChannelsEngineDeps) {
    this.mastra = deps.mastra;
    this.defaultProvider = deps.defaultProvider;
    this.telemetry = deps.telemetry;
    const memoryStore = deps.mastra.getStorage()?.stores?.memory;
    if (memoryStore) {
      this.stateAdapter = new MastraStateAdapter(memoryStore);
    }
  }

  getStateAdapter(): MastraStateAdapter | undefined {
    return this.stateAdapter;
  }

  getDefaultProvider(): MatrixWebhookChannelProvider {
    return this.defaultProvider;
  }

  listProviders(): ChannelPlatformInfo[] {
    const map = this.mastra.getChannelProviders() ?? {};
    const infos: ChannelPlatformInfo[] = [];
    for (const [id, provider] of Object.entries(map)) {
      if (provider.getInfo) {
        infos.push(provider.getInfo());
      } else {
        infos.push({
          id,
          name: id,
          isConfigured: true,
        });
      }
    }
    return infos;
  }

  async connectAgent(
    providerId: string,
    agentId: string,
    options?: Record<string, unknown>,
  ): Promise<ChannelConnectResult> {
    const provider = this.mastra.getChannelProvider(providerId);
    if (!provider || !provider.connect) {
      throw new Error(`Channel provider "${providerId}" does not support connect().`);
    }
    const result = await provider.connect(agentId, options);
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.channels.connect",
        { providerId, agentId, resultType: result.type },
        async () => {},
      );
    }
    return result;
  }

  async disconnectAgent(providerId: string, agentId: string): Promise<void> {
    const provider = this.mastra.getChannelProvider(providerId);
    if (!provider || !provider.disconnect) {
      throw new Error(`Channel provider "${providerId}" does not support disconnect().`);
    }
    await provider.disconnect(agentId);
  }

  async listInstallations(providerId?: string): Promise<ChannelInstallationInfo[]> {
    const providers = providerId
      ? [this.mastra.getChannelProvider(providerId)].filter((p): p is ChannelProvider => Boolean(p))
      : Object.values(this.mastra.getChannelProviders() ?? {});

    const all: ChannelInstallationInfo[] = [];
    for (const provider of providers) {
      if (provider.listInstallations) {
        const list = await provider.listInstallations();
        all.push(...list);
      }
    }
    return all;
  }

  /**
   * Dispatches an inbound channel message directly to a registered Mastra agent,
   * recording thread state in `MastraStateAdapter` and returning the reply.
   */
  async dispatchMessage(msg: ChannelDispatchMessage): Promise<ChannelDispatchResult> {
    const agent =
      this.mastra.getAgentById(msg.agentId) ?? this.mastra.getAgent(msg.agentId);
    if (!agent) {
      throw new Error(`Agent "${msg.agentId}" is not registered on Mastra.`);
    }

    const generated = await agent.generate(msg.text);
    const result: ChannelDispatchResult = {
      messageId: randomUUID(),
      channelId: msg.channelId,
      agentId: msg.agentId,
      threadId: msg.threadId,
      replyText: generated.text ?? "",
      timestamp: new Date().toISOString(),
    };

    this.recentDispatches.push(result);
    while (this.recentDispatches.length > 100) {
      this.recentDispatches.shift();
    }

    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.channels.dispatch",
        {
          channelId: msg.channelId,
          agentId: msg.agentId,
          threadId: msg.threadId,
          replyLength: result.replyText.length,
        },
        async () => {},
      );
    }
    return result;
  }

  getRecentDispatches(limit = 30): ChannelDispatchResult[] {
    return this.recentDispatches.slice(-Math.max(1, limit));
  }

  getStatus() {
    return {
      engine: "@mastra/core/channels",
      providers: this.listProviders(),
      recentDispatchCount: this.recentDispatches.length,
    };
  }
}
