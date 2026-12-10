import { Mastra } from "@mastra/core";
import type { IDeployer } from "@mastra/core/deployer";
import type { ObservabilityEntrypoint } from "@mastra/core/observability";
import type { CoreConfig, PgVectorStore } from "@matrix-agent/core-infra";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import { createMatrixObservability } from "../observability/mastra-observability.ts";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";
import { createPostgresWorkflowStorage } from "../workflows/mastra-workflows.ts";
import { createMastraDeployer } from "./deployer.ts";

export interface UnifiedMastraDeps {
  config: CoreConfig;
  store: PgVectorStore;
  mcpHub: MatrixMCPHub;
  deployer?: IDeployer;
  telemetry?: MatrixTelemetry;
  observability?: ObservabilityEntrypoint;
}

/**
 * Creates the single unified `Mastra` runtime shared across:
 * - `MastraChatEngine` (`matrixChat` agent)
 * - `MatrixWorkflowEngine` (all registered vNext workflows + sub-workflows)
 * - `MatrixAgentNetworkEngine` (`researchAgent`, `workspaceAgent`, `writerAgent`, `networkSupervisor`)
 * - `MatrixMCPHub` (`mcpServers`)
 * - `MatrixObservability` (`@mastra/core/observability` tracing + `scoreTraces`)
 * - `@mastra/hono` (`MastraServer`) + Mastra Studio / Playground
 * - Optional `@mastra/deployer-*` (`VercelDeployer` / `CloudflareDeployer` / `NetlifyDeployer`)
 */
export function createUnifiedMastra(deps: UnifiedMastraDeps): Mastra {
  const storage = createPostgresWorkflowStorage(deps.store);
  const deployer = deps.deployer ?? createMastraDeployer(deps.config);
  const observability =
    deps.observability ??
    createMatrixObservability({
      config: deps.config,
      telemetry: deps.telemetry,
    });

  return new Mastra({
    storage,
    observability,
    mcpServers: deps.mcpHub.getMastraMCPServers(),
    ...(deployer ? { deployer } : {}),
    server: {
      host: deps.config.OMNI_HOST,
      port: deps.config.OMNI_PORT,
      apiPrefix: deps.config.MASTRA_API_PREFIX,
      studioBase: deps.config.MASTRA_STUDIO_BASE_PATH,
    },
  });
}

/**
 * Registers the specialist and supervisor agents from `MatrixAgentNetworkEngine`
 * onto the unified `Mastra` instance so they appear in Mastra Studio / Playground
 * and `@mastra/hono` `/agents` endpoints.
 */
export function registerNetworkAgentsOnMastra(
  mastra: Mastra,
  networkEngine: MatrixAgentNetworkEngine,
): void {
  const agents = networkEngine.getStudioAgents("local");
  for (const [key, agent] of Object.entries(agents)) {
    mastra.addAgent(agent, key);
  }
}

/**
 * Registers all `@mastra/evals` prebuilt & custom `createScorer()` instances
 * onto the unified `Mastra` runtime so they are accessible in Mastra Studio /
 * Playground and `@mastra/hono` `/scores` endpoints.
 */
export function registerScorersOnMastra(
  mastra: Mastra,
  evalsEngine: MatrixEvalsEngine,
): string[] {
  return evalsEngine.registerOnMastra(mastra);
}
