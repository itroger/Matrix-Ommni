import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import type { Mastra } from "@mastra/core";
import {
  MastraStateAdapter,
  type ChannelConnectResult,
  type ChannelInstallationInfo,
  type ChannelPlatformInfo,
  type ChannelProvider,
} from "@mastra/core/channels";
import type { ApiRoute } from "@mastra/core/server";

export {
  MastraStateAdapter,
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

const CHANNEL_DISPATCH_LIST_KEY = "matrix:channels:recent_dispatches";
const MAX_RECENT_DISPATCHES = 100;

async function generateWithOptionalMemory(
  mastra: Mastra,
  agentId: string,
  text: string,
  threadId: string,
  resourceId: string,
) {
  const agent = mastra.getAgentById(agentId) ?? mastra.getAgent(agentId);
  if (!agent) {
    throw new Error(`Agent "${agentId}" is not registered on Mastra.`);
  }
  const hasMemory = Boolean(await agent.getMemory?.().catch(() => undefined));
  if (hasMemory) {
    return agent.generate(text, {
      memory: {
        thread: threadId,
        resource: resourceId,
      },
    });
  }
  return agent.generate(text);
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
  private stateAdapter?: MastraStateAdapter;
  private readonly installations = new Map<string, ChannelInstallationInfo>();
  private hydrated = false;
  private configured = true;
  private readonly stateKey = "channel:matrix-webhook:installations";

  __attach(mastra: Mastra): void {
    this.mastra = mastra;
    const memoryStore = mastra.getStorage()?.stores?.memory;
    if (memoryStore) {
      this.stateAdapter = new MastraStateAdapter(memoryStore);
    }
  }

  private async hydrateInstallations(): Promise<void> {
    if (this.hydrated || !this.stateAdapter) return;
    this.hydrated = true;
    try {
      const saved = await this.stateAdapter.get<
        Array<Omit<ChannelInstallationInfo, "installedAt"> & { installedAt?: string | Date }>
      >(this.stateKey);
      if (Array.isArray(saved)) {
        for (const item of saved) {
          if (item?.agentId && !this.installations.has(item.agentId)) {
            this.installations.set(item.agentId, {
              ...item,
              installedAt: item.installedAt ? new Date(item.installedAt) : new Date(),
            });
          }
        }
      }
    } catch {
      // Storage may not be initialized in offline unit tests.
    }
  }

  private async persistInstallations(): Promise<void> {
    if (!this.stateAdapter) return;
    try {
      await this.stateAdapter.set(this.stateKey, Array.from(this.installations.values()));
    } catch {
      // Non-fatal in unit tests without live DB tables.
    }
  }

  async initialize(): Promise<void> {
    await this.hydrateInstallations();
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
    await this.hydrateInstallations();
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
    await this.persistInstallations();
    return {
      type: "immediate",
      installationId: id,
    };
  }

  async disconnect(agentId: string): Promise<void> {
    await this.hydrateInstallations();
    this.installations.delete(agentId);
    await this.persistInstallations();
  }

  async listInstallations(): Promise<ChannelInstallationInfo[]> {
    await this.hydrateInstallations();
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
          const threadId = body.threadId ?? `channel:${this.id}:${agentId}`;
          const resourceId = body.userId ?? `channel-user:${this.id}`;
          let generated;
          try {
            generated = await generateWithOptionalMemory(
              this.mastra,
              agentId,
              body.text,
              threadId,
              resourceId,
            );
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return c.json({ error: msg }, msg.includes("not registered") ? 404 : 500);
          }
          return c.json({
            messageId: randomUUID(),
            channelId: this.id,
            agentId,
            threadId,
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
}

/**
 * Channels Engine wrapping Mastra's `@mastra/core/channels` (`ChannelProvider`,
 * `MastraStateAdapter`).
 */
export class MatrixChannelsEngine {
  private readonly mastra: Mastra;
  private readonly defaultProvider: MatrixWebhookChannelProvider;
  private readonly stateAdapter?: MastraStateAdapter;
  private readonly recentDispatches: ChannelDispatchResult[] = [];

  constructor(deps: MatrixChannelsEngineDeps) {
    this.mastra = deps.mastra;
    this.defaultProvider = deps.defaultProvider;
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
    return provider.connect(agentId, options);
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
   * preserving conversation memory per `threadId` and persisting channel thread
   * state in `MastraStateAdapter`.
   */
  async dispatchMessage(msg: ChannelDispatchMessage): Promise<ChannelDispatchResult> {
    const resourceId = msg.userId ?? `channel-user:${msg.channelId}`;
    const generated = await generateWithOptionalMemory(
      this.mastra,
      msg.agentId,
      msg.text,
      msg.threadId,
      resourceId,
    );
    const result: ChannelDispatchResult = {
      messageId: randomUUID(),
      channelId: msg.channelId,
      agentId: msg.agentId,
      threadId: msg.threadId,
      replyText: generated.text ?? "",
      timestamp: new Date().toISOString(),
    };

    if (this.stateAdapter) {
      try {
        await this.stateAdapter.set(`channel:thread:${msg.channelId}:${msg.threadId}`, {
          channelId: msg.channelId,
          agentId: msg.agentId,
          threadId: msg.threadId,
          userId: resourceId,
          lastMessageId: result.messageId,
          lastTimestamp: result.timestamp,
          ...(msg.metadata ? { metadata: msg.metadata } : {}),
        });
        await this.stateAdapter.appendToList(CHANNEL_DISPATCH_LIST_KEY, result, {
          maxLength: MAX_RECENT_DISPATCHES,
        });
      } catch {
        // Storage may be unavailable in offline/mocked setups; keep in-memory fallback.
      }
    }

    this.recentDispatches.push(result);
    while (this.recentDispatches.length > MAX_RECENT_DISPATCHES) {
      this.recentDispatches.shift();
    }

    return result;
  }

  async getThreadState(channelId: string, threadId: string): Promise<Record<string, unknown> | null> {
    if (!this.stateAdapter) return null;
    try {
      return (
        (await this.stateAdapter.get<Record<string, unknown>>(
          `channel:thread:${channelId}:${threadId}`,
        )) ?? null
      );
    } catch {
      return null;
    }
  }

  getRecentDispatches(limit = 30): ChannelDispatchResult[] {
    return this.recentDispatches.slice(-Math.max(1, limit));
  }

  getStatus() {
    return {
      engine: "@mastra/core/channels",
      providers: this.listProviders(),
      stateAdapterReady: Boolean(this.stateAdapter),
      recentDispatchCount: this.recentDispatches.length,
    };
  }
}
