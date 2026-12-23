import {
  type CoreConfig,
  type EmbeddingProvider,
  type ImageGenProvider,
  localModelProvider,
  type MatrixPostgresStore,
  type ModelRouter,
} from "@matrix-agent/core-infra";
import type { Hono } from "hono";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { MatrixMCPHub } from "../../mastra/mcp/mastra-mcp.ts";
import type { OpenCodeV2Engine } from "../../opencode/execution/engine.ts";

export interface HealthRoutesDeps {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  store: MatrixPostgresStore;
  modelRouter: ModelRouter;
  mcpHub: MatrixMCPHub;
  imageGen: ImageGenProvider;
  bus: SSEEventBus;
  opencodeEngine: OpenCodeV2Engine;
  defaultWorkspace: string;
  resolveSessionWorkspace: (rawPath: string) => string | null;
}

/** Health, model catalog, and OpenCode MCP discovery endpoints. */
export function registerHealthRoutes(app: Hono, basePath: string, deps: HealthRoutesDeps): void {
  const {
    config,
    embedder,
    store,
    modelRouter,
    mcpHub,
    imageGen,
    bus,
    opencodeEngine,
    defaultWorkspace,
    resolveSessionWorkspace,
  } = deps;
  const openCodeEnabled = config.OPENCODE_ENABLED !== false;

  app.get("/health", async (c) => {
    const [
      dbHealth,
      mlxHealth,
      vlmHealth,
      opencodeHealth,
      imageGenHealth,
      opencodeMcpServers,
      modelRegistry,
    ] = await Promise.all([
      store.healthCheck(),
      modelRouter.checkLocalMLXHealth(),
      modelRouter.checkLocalVLMHealth(),
      openCodeEnabled ? opencodeEngine.checkHealth() : { ok: false, error: "OpenCode disabled" },
      imageGen.checkHealth(),
      // Best-effort: listMcpServers already swallows errors and returns [].
      // Scoped to the default workspace so the count matches what clients
      // see on ${basePath}/opencode/mcp without a workspace param.
      openCodeEnabled ? opencodeEngine.listMcpServers(defaultWorkspace) : [],
      modelRouter.registry.snapshot(),
    ]);

    return c.json({
      status: dbHealth.ok ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      services: {
        postgres: dbHealth,
        mlxLocal: mlxHealth,
        mlxVlm: vlmHealth,
        opencodeV2: opencodeHealth,
        cloud: modelRouter.getCloudStatus(),
        embedding: embedder.getInfo(),
        imageGen: imageGenHealth,
        mlxModels: modelRouter.listLocalModels(),
        modelRegistry,
        mlxQueue: modelRouter.mlxQueue.snapshot(),
        sseConnections: bus.activeConnectionCount(),
        // 口径: MCP 数 = Matrix Chat 注册表工具数 + OpenCode MCP 服务器数.
        // OpenCode's SDK does not expose per-server tool counts, so each
        // connected OpenCode server counts as one entry — matching what the
        // web sidebar badge shows in Code mode (one summary per server).
        mcpToolsCount: mcpHub.listTools().length + opencodeMcpServers.length,
      },
    });
  });

  app.get(`${basePath}/models`, async (c) => {
    const rawMode = c.req.query("mode");
    const mode = rawMode === "code" ? "code" : "chat";
    const models = modelRouter.listSelectableModels();
    const profiles = Object.fromEntries(
      models.map((model) => [
        model.modelId,
        model.provider === "deepseek" || model.provider === "opencode"
          ? modelRouter.getConfiguredModelProfile(model.provider, model.modelId)
          : modelRouter.getConfiguredModelProfile(
              localModelProvider(config, model.modelId),
              model.modelId,
            ),
      ]),
    );
    return c.json({
      mode,
      models,
      profiles,
    });
  });

  // OpenCode-native MCP servers (Code mode). The Matrix MCP registry below is
  // intentionally Chat-only; Code mode tools live inside OpenCode.
  app.get(`${basePath}/opencode/mcp`, async (c) => {
    const rawWorkspace = c.req.query("workspace")?.trim();
    // Without this check the endpoint would load OpenCode config for arbitrary
    // directories (e.g. /etc), letting a client probe paths outside the roots
    // and potentially mounting MCP servers defined there.
    const workspace = rawWorkspace
      ? (resolveSessionWorkspace(rawWorkspace) ?? undefined)
      : undefined;
    if (rawWorkspace && !workspace) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const servers = await opencodeEngine.listMcpServers(workspace);
    return c.json({ servers });
  });
}
