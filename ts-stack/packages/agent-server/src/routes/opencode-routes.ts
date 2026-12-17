import type { Hono } from "hono";
import { registerOpenCodeActionRoutes } from "./opencode/action-routes.ts";
import { registerOpenCodeDiscoveryRoutes } from "./opencode/discovery-routes.ts";
import { registerOpenCodeFsRoutes } from "./opencode/fs-routes.ts";
import { createOpenCodeRouteContext, type OpenCodeRoutesDeps } from "./opencode/shared.ts";

export type { OpenCodeRoutesDeps } from "./opencode/shared.ts";

/**
 * Registers OpenCode 2.x capability discovery & filesystem endpoints
 * (`command`, `skill`, `reference`, `fs`) plus session-scoped `session.command`
 * and `session.skill` actions.
 *
 * Split by business domain into `./opencode/*-routes.ts`; this entrypoint
 * wires the shared workspace boundary and OpenCode-disabled gate.
 *
 * OPENCODE_DELEGATION controls Mastra tools. Only the global
 * OPENCODE_ENABLED switch disables these native client endpoints.
 *
 * All endpoints live under the dynamic `basePath` prefix (default
 * `/api/mastra/matrix`, derived from `MASTRA_API_PREFIX`).
 */
export function registerOpenCodeRoutes(
  app: Hono,
  basePath: string,
  deps: OpenCodeRoutesDeps,
): void {
  if (deps.config.OPENCODE_ENABLED === false) {
    for (const path of ["opencode/*", "sessions/:id/command", "sessions/:id/skill"]) {
      app.all(`${basePath}/${path}`, (c) => c.json({ error: "OpenCode disabled" }, 503));
    }
    return;
  }

  const ctx = createOpenCodeRouteContext(deps);
  registerOpenCodeDiscoveryRoutes(app, basePath, ctx);
  registerOpenCodeFsRoutes(app, basePath, ctx);
  registerOpenCodeActionRoutes(app, basePath, ctx);
}
