import { type CoreConfig, loadCoreConfig } from "@matrix-agent/core-infra";
import { readLocalAuthToken } from "@matrix-agent/shared-types/local-auth";
import { proxy } from "hono/proxy";

// Mastra CLI 1.44 supports server routing but has no server-side header hook.
// Remove this bridge once standalone Studio supports local credential providers.
export function startStudioBridge(
  config: Pick<
    CoreConfig,
    "OMNI_HOST" | "OMNI_PORT" | "OMNI_AUTH_TOKEN" | "MASTRA_STUDIO_PORT" | "MASTRA_API_PREFIX"
  >,
  readToken = readLocalAuthToken,
) {
  const {
    OMNI_HOST: host,
    OMNI_PORT: port,
    MASTRA_STUDIO_PORT: studioPort,
    MASTRA_API_PREFIX: prefix,
  } = config;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) return;
  const token = config.OMNI_AUTH_TOKEN?.trim() || readToken();
  if (!token) return;
  const target = `http://${host.includes(":") ? "[::1]" : "127.0.0.1"}:${port}`;
  const origins = new Set([
    `http://localhost:${studioPort}`,
    `http://127.0.0.1:${studioPort}`,
    `http://[::1]:${studioPort}`,
  ]);
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (
        req.headers.get("host") !== `127.0.0.1:${server.port}` ||
        !origins.has(req.headers.get("origin") ?? "") ||
        (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`))
      ) {
        return new Response(null, { status: 403 });
      }
      try {
        return await proxy(target + url.pathname + url.search, {
          raw: req,
          redirect: "manual",
          customFetch(request) {
            request.headers.delete("host");
            request.headers.delete("cookie");
            if (request.method !== "OPTIONS" && !request.headers.has("authorization")) {
              request.headers.set("authorization", `Bearer ${token}`);
            }
            return fetch(request, { redirect: "manual", proxy: "" });
          },
        });
      } catch {
        return new Response("Agent Server unavailable", { status: 502 });
      }
    },
  });
}

if (import.meta.main) {
  const config = loadCoreConfig();
  const bridge = startStudioBridge(config);
  const cli = Bun.spawn(
    [
      "mastra",
      "studio",
      "--port",
      String(config.MASTRA_STUDIO_PORT),
      "--server-host",
      bridge ? "127.0.0.1" : config.OMNI_HOST,
      "--server-port",
      String(bridge?.port ?? config.OMNI_PORT),
      "--server-api-prefix",
      config.MASTRA_API_PREFIX,
      ...process.argv.slice(2),
    ],
    { stdout: "inherit", stderr: "inherit" },
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => cli.kill(signal));
  }
  process.exitCode = await cli.exited;
  await bridge?.stop(true);
}
