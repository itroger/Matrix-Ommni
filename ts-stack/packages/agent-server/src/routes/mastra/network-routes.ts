import { NetworkRunRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import type { MatrixAgentNetworkEngine } from "../../mastra/network/mastra-network.ts";
import { listNetworkSpecialists } from "../../mastra/network/network-types.ts";

export interface NetworkRoutesDeps {
  networkEngine: MatrixAgentNetworkEngine;
}

/** Agent Network Matrix orchestration endpoints. */
export function registerNetworkRoutes(app: Hono, basePath: string, deps: NetworkRoutesDeps): void {
  const { networkEngine } = deps;

  app.get(`${basePath}/network/agents`, (c) => {
    return c.json({
      networkName: "matrix-collaborative-network",
      agents: listNetworkSpecialists(),
    });
  });

  app.post(`${basePath}/network/run`, async (c) => {
    const parsed = NetworkRunRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    try {
      const result = await networkEngine.runTask({
        task: parsed.data.task,
        modelTier: parsed.data.modelTier,
      });
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  // Native `POST {MASTRA_API_PREFIX}/agents/networkSupervisor/network` serves
  // the raw Mastra `supervisor.network()` routing loop for clients
  // (`@mastra/client-js` `agent.network()`).
}
