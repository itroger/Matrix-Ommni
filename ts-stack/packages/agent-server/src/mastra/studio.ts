import type { Mastra } from "@mastra/core";
import {
  MastraServer,
  type HonoBindings,
  type HonoVariables,
} from "@mastra/hono";
import { Hono, type Context } from "hono";
import type { CoreConfig } from "@matrix-agent/core-infra";
import { describeMastraDeployer, type MastraDeployerInfo } from "./deployer.ts";

export interface MastraStudioMountResult {
  mastraServer: MastraServer;
  /** Resolves once `@mastra/hono`'s `MastraServer.init()` has finished registering all routes. */
  ready: Promise<void>;
  getInfo: () => MastraStudioInfo;
}

export interface MastraStudioInfo {
  studio: {
    mode: "standalone-cli";
    standalonePort: number;
    standaloneUrl: string;
    standaloneCommand: string;
  };
  serverAdapter: {
    package: "@mastra/hono";
    apiPrefix: string;
    openapiUrl: string;
  };
  deployer: MastraDeployerInfo;
  registered: {
    agents: string[];
    workflows: string[];
    mcpServers: string[];
  };
}

/**
 * Mounts `@mastra/hono` (`MastraServer`) onto the self-built Hono `app` under
 * `config.MASTRA_API_PREFIX` (default `/api/mastra`).
 *
 * `MastraServer` is mounted on a scoped Hono sub-app so its internal context
 * middleware never interferes with Matrix Agent's custom routes, OpenCode, or SSE routes,
 * while still inheriting the root app's Host, Origin/CORS, and Bearer token guards.
 *
 * Mastra Studio UI is intentionally not embedded here; launch it via the official
 * `mastra studio` CLI (`bun run studio`) so Studio upgrades stay decoupled from the server.
 */
export function mountMastraStudioAndAdapter(
  app: Hono,
  params: {
    mastra: Mastra;
    config: CoreConfig;
  },
): MastraStudioMountResult {
  const { mastra, config } = params;
  const apiPrefix = config.MASTRA_API_PREFIX;

  // Mount @mastra/hono MastraServer on a scoped sub-app
  const mastraApiApp = new Hono<{
    Bindings: HonoBindings;
    Variables: HonoVariables;
  }>();
  const mastraServer = new MastraServer({
    app: mastraApiApp,
    mastra,
    prefix: apiPrefix,
    openapiPath: "/openapi.json",
  });
  const ready = mastraServer.init();

  const getInfo = (): MastraStudioInfo => {
    const agents = Object.keys(mastra.listAgents());
    const workflows = Object.keys(mastra.listWorkflows());
    const mcpServers = Object.keys(mastra.listMCPServers() ?? {});
    const hostForUrl = config.OMNI_HOST === "0.0.0.0" ? "127.0.0.1" : config.OMNI_HOST;
    const baseUrl = `http://${hostForUrl}:${config.OMNI_PORT}`;

    return {
      studio: {
        mode: "standalone-cli",
        standalonePort: config.MASTRA_STUDIO_PORT,
        standaloneUrl: `http://localhost:${config.MASTRA_STUDIO_PORT}`,
        standaloneCommand:
          `bunx mastra studio --port ${config.MASTRA_STUDIO_PORT} ` +
          `--server-host ${hostForUrl} --server-port ${config.OMNI_PORT} ` +
          `--server-api-prefix ${apiPrefix}`,
      },
      serverAdapter: {
        package: "@mastra/hono",
        apiPrefix,
        openapiUrl: `${baseUrl}${apiPrefix}/openapi.json`,
      },
      deployer: describeMastraDeployer(config),
      registered: {
        agents,
        workflows,
        mcpServers,
      },
    };
  };

  // Expose status endpoint on the inner sub-app (the outer catch-all
  // `app.all(apiPrefix/*)` forwarding is registered first and would swallow
  // any later outer-app route under the prefix). Auth is inherited from the
  // root app's Bearer guard.
  mastraApiApp.get(`${apiPrefix}/matrix/mastra/studio/info`, (c) => c.json(getInfo()));

  const forwardToMastraApi = async (c: Context) => {
    await ready;
    return mastraApiApp.fetch(c.req.raw);
  };
  app.all(apiPrefix, forwardToMastraApi);
  app.all(`${apiPrefix}/*`, forwardToMastraApi);

  return {
    mastraServer,
    ready,
    getInfo,
  };
}
