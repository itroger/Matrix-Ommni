import type { Hono } from "hono";
import { registerApprovalRoutes } from "./core/approval-routes.ts";
import { registerEventRoutes } from "./core/event-routes.ts";
import { registerFormRoutes } from "./core/form-routes.ts";
import { registerHealthRoutes } from "./core/health-routes.ts";
import { registerMessageRoutes } from "./core/message-routes.ts";
import type { CoreRoutesDeps } from "./core/route-deps.ts";
import { createSessionWorkspaceBoundary } from "./core/session-helpers.ts";
import { registerSessionRoutes } from "./core/session-routes.ts";

export type { CoreRoutesDeps } from "./core/route-deps.ts";

/**
 * Core HTTP API aggregator: health/models, sessions, mode switching, message
 * dispatch, forms, approvals and SSE. Business domains are split into
 * `./core/*-routes.ts`; this entrypoint only derives the workspace security
 * boundary and wires the domain registrars.
 *
 * All non-health endpoints live under the dynamic `basePath` prefix (default
 * `/api/mastra/matrix`, derived from `MASTRA_API_PREFIX`); `GET /health`
 * stays at the root.
 */
export function registerCoreRoutes(app: Hono, basePath: string, deps: CoreRoutesDeps): void {
  const { config, store, embedder, modelRouter, mcpHub, imageGen, bus, opencodeEngine } = deps;
  const workspace = createSessionWorkspaceBoundary(config);

  if (config.OPENCODE_ENABLED === false) {
    app.all(`${basePath}/opencode/mcp`, (c) => c.json({ error: "OpenCode disabled" }, 503));
  }

  registerHealthRoutes(app, basePath, {
    config,
    embedder,
    store,
    modelRouter,
    mcpHub,
    imageGen,
    bus,
    opencodeEngine,
    defaultWorkspace: workspace.defaultWorkspace,
    resolveSessionWorkspace: workspace.resolveSessionWorkspace,
  });
  registerFormRoutes(app, basePath, {
    store,
    opencodeEngine,
    questionGate: deps.questionGate,
    openCodeEnabled: config.OPENCODE_ENABLED !== false,
  });
  registerSessionRoutes(app, basePath, {
    config,
    store,
    memoryEngine: deps.memoryEngine,
    modelRouter,
    bus,
    opencodeEngine,
    memoryBridge: deps.memoryBridge,
    approvalGate: deps.approvalGate,
    questionGate: deps.questionGate,
    turns: deps.turns,
    discardPartialOnStop: deps.discardPartialOnStop,
    workspace,
  });
  registerMessageRoutes(app, basePath, {
    config,
    store,
    memoryEngine: deps.memoryEngine,
    memoryBridge: deps.memoryBridge,
    bus,
    opencodeEngine,
    turns: deps.turns,
    discardPartialOnStop: deps.discardPartialOnStop,
  });
  registerApprovalRoutes(app, basePath, {
    store,
    approvalGate: deps.approvalGate,
  });
  registerEventRoutes(app, basePath, { bus });
}
