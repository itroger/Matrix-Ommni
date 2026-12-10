import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve, sep } from "node:path";
import type { Mastra } from "@mastra/core";
import {
  MastraServer,
  type HonoBindings,
  type HonoVariables,
} from "@mastra/hono";
import { Hono, type Context } from "hono";
import type { CoreConfig } from "@matrix-agent/core-infra";
import { describeMastraDeployer, type MastraDeployerInfo } from "./deployer.ts";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

export interface MastraStudioMountResult {
  mastraServer: MastraServer;
  /** Resolves once `@mastra/hono`'s `MastraServer.init()` has finished registering all routes. */
  ready: Promise<void>;
  studioAssetsDir: string | null;
  getInfo: () => MastraStudioInfo;
}

export interface MastraStudioInfo {
  studio: {
    enabled: boolean;
    basePath: string;
    url: string;
    assetsAvailable: boolean;
    standalonePort: number;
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
 * Locates the pre-built Mastra Studio SPA directory (`mastra/dist/studio`),
 * honoring an optional `MASTRA_STUDIO_PATH` environment override.
 */
export function resolveStudioAssetsDir(overridePath?: string): string | null {
  const candidates: string[] = [];
  if (overridePath?.trim()) {
    candidates.push(resolve(overridePath.trim()));
  }
  if (process.env.MASTRA_STUDIO_PATH?.trim()) {
    candidates.push(resolve(process.env.MASTRA_STUDIO_PATH.trim()));
  }

  try {
    const require = createRequire(import.meta.url);
    const mastraPkgPath = require.resolve("mastra/package.json");
    candidates.push(join(dirname(mastraPkgPath), "dist", "studio"));
  } catch {
    // `mastra` devDependency may not be installed in minimal production bundles
  }

  for (const dir of candidates) {
    if (existsSync(join(dir, "index.html"))) {
      return dir;
    }
  }
  return null;
}

/**
 * Substitutes Mastra Studio's `%%MASTRA_*%%` runtime placeholders in `index.html`
 * so the embedded SPA connects directly to the host Hono server's `@mastra/hono` prefix.
 */
export function renderStudioIndexHtml(
  template: string,
  params: {
    protocol: string;
    host: string;
    port: string;
    apiPrefix: string;
    studioBasePath: string;
    hideCloudCta: boolean;
    instanceId: string;
  },
): string {
  const replacements: Record<string, string> = {
    "%%MASTRA_SERVER_PROTOCOL%%": params.protocol,
    "%%MASTRA_SERVER_HOST%%": params.host,
    "%%MASTRA_SERVER_PORT%%": params.port,
    "%%MASTRA_API_PREFIX%%": params.apiPrefix,
    "%%MASTRA_STUDIO_BASE_PATH%%": params.studioBasePath,
    "%%MASTRA_HIDE_CLOUD_CTA%%": String(params.hideCloudCta),
    "%%MASTRA_TELEMETRY_DISABLED%%": "true",
    "%%MASTRA_AUTO_DETECT_URL%%": "true",
    "%%MASTRA_DEV_SERVER_INSTANCE_ID%%": params.instanceId,
  };

  let html = template;
  for (const [placeholder, value] of Object.entries(replacements)) {
    html = html.replaceAll(placeholder, value);
  }
  // Clear any remaining optional Mastra placeholders so no raw `%%...%%` leaks.
  return html.replace(/%%MASTRA_[A-Z0-9_]+%%/g, "");
}

function resolveRequestOriginParts(
  reqUrl: string,
  config: CoreConfig,
): { protocol: string; host: string; port: string } {
  try {
    const parsed = new URL(reqUrl);
    const protocol = parsed.protocol.replace(/:$/, "") || "http";
    const host = parsed.hostname || config.OMNI_HOST;
    const port =
      parsed.port ||
      (protocol === "https" ? "443" : String(config.OMNI_PORT));
    return { protocol, host, port };
  } catch {
    return {
      protocol: "http",
      host: config.OMNI_HOST,
      port: String(config.OMNI_PORT),
    };
  }
}

/**
 * Mounts `@mastra/hono` (`MastraServer`) onto the self-built Hono `app` under
 * `config.MASTRA_API_PREFIX` (default `/api/mastra`), and optionally serves the
 * embedded Mastra Studio / Playground SPA at `config.MASTRA_STUDIO_BASE_PATH`
 * (default `/studio`).
 *
 * `MastraServer` is mounted on a scoped Hono sub-app so its internal context
 * middleware never interferes with Matrix Agent's custom routes, OpenCode, or SSE routes,
 * while still inheriting the root app's Host, Origin/CORS, and Bearer token guards.
 */
export function mountMastraStudioAndAdapter(
  app: Hono,
  params: {
    mastra: Mastra;
    config: CoreConfig;
    studioAssetsDir?: string | null;
  },
): MastraStudioMountResult {
  const { mastra, config } = params;
  const apiPrefix = config.MASTRA_API_PREFIX;
  const studioBasePath = config.MASTRA_STUDIO_BASE_PATH;
  const instanceId = randomUUID();

  // 1. Mount @mastra/hono MastraServer on a scoped sub-app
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

  // 2. Optionally mount embedded Mastra Studio / Playground UI
  const studioAssetsDir =
    params.studioAssetsDir !== undefined
      ? params.studioAssetsDir
      : resolveStudioAssetsDir();

  if (config.MASTRA_STUDIO_ENABLED && studioAssetsDir) {
    const resolvedRoot = resolve(studioAssetsDir);
    const indexHtmlTemplate = readFileSync(join(resolvedRoot, "index.html"), "utf8");

    const serveIndexHtml = (c: Context) => {
      const origin = resolveRequestOriginParts(c.req.url, config);
      const html = renderStudioIndexHtml(indexHtmlTemplate, {
        protocol: origin.protocol,
        host: origin.host,
        port: origin.port,
        apiPrefix,
        studioBasePath,
        hideCloudCta: config.MASTRA_STUDIO_HIDE_CLOUD_CTA,
        instanceId,
      });
      return c.html(html, 200, {
        "Cache-Control": "no-cache",
      });
    };

    // Lightweight SSE endpoint for Studio's built-in reload watcher
    app.get(`${studioBasePath}/refresh-events`, (c) => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(`id: ${instanceId}\ndata: connected\n\n`),
          );
          const timer = setInterval(() => {
            try {
              controller.enqueue(encoder.encode(": keepalive\n\n"));
            } catch {
              clearInterval(timer);
            }
          }, 30_000);
          c.req.raw.signal.addEventListener("abort", () => {
            clearInterval(timer);
            try {
              controller.close();
            } catch {
              // Already closed
            }
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    });

    app.get(studioBasePath, (c) => c.redirect(`${studioBasePath}/`, 302));
    app.get(`${studioBasePath}/`, serveIndexHtml);

    app.get(`${studioBasePath}/*`, (c) => {
      const pathname = new URL(c.req.url).pathname;
      const relativeEncoded = pathname.slice(studioBasePath.length).replace(/^\/+/, "");
      if (!relativeEncoded) {
        return serveIndexHtml(c);
      }

      let relativeRaw: string;
      try {
        relativeRaw = decodeURIComponent(relativeEncoded);
      } catch {
        return c.json({ error: "Invalid path encoding" }, 400);
      }

      if (relativeRaw.includes("\0")) {
        return c.json({ error: "Forbidden" }, 403);
      }

      const candidate = resolve(resolvedRoot, relativeRaw);
      // Strict path-traversal guard
      if (candidate !== resolvedRoot && !candidate.startsWith(resolvedRoot + sep)) {
        return c.json({ error: "Forbidden" }, 403);
      }

      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = extname(candidate).toLowerCase();
        if (ext === ".html") {
          return serveIndexHtml(c);
        }
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        const bytes = readFileSync(candidate);
        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": contentType,
            "Cache-Control": relativeRaw.startsWith("assets/")
              ? "public, max-age=31536000, immutable"
              : "no-cache",
          },
        });
      }

      // SPA fallback for client-side routes (e.g. /studio/agents, /studio/workflows)
      return serveIndexHtml(c);
    });
  }

  const getInfo = (): MastraStudioInfo => {
    const agents = Object.keys(mastra.listAgents());
    const workflows = Object.keys(mastra.listWorkflows());
    const mcpServers = Object.keys(mastra.listMCPServers() ?? {});
    const hostForUrl = config.OMNI_HOST === "0.0.0.0" ? "127.0.0.1" : config.OMNI_HOST;
    const baseUrl = `http://${hostForUrl}:${config.OMNI_PORT}`;

    return {
      studio: {
        enabled: config.MASTRA_STUDIO_ENABLED && studioAssetsDir !== null,
        basePath: studioBasePath,
        url: `${baseUrl}${studioBasePath}/`,
        assetsAvailable: studioAssetsDir !== null,
        standalonePort: config.MASTRA_STUDIO_PORT,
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

  return {
    mastraServer,
    ready,
    studioAssetsDir,
    getInfo,
  };
}
