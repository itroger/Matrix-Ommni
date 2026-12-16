import { Mastra } from "@mastra/core";
import type { IDeployer } from "@mastra/core/deployer";
import { scoreTracesWorkflow } from "@mastra/core/evals/scoreTraces";
import type { ObservabilityEntrypoint } from "@mastra/core/observability";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { PostgresStore } from "@mastra/pg";
import type { CoreConfig } from "@matrix-agent/core-infra";
import {
  createMatrixMastraAuth,
  type MatrixMastraAuthProvider,
} from "../auth/mastra-auth.ts";
import { createMatrixBackgroundTasksConfig } from "../background-tasks/mastra-background-tasks.ts";
import type { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import {
  createMatrixMastraLogger,
  type MatrixMastraLoggerBundle,
} from "../logger/mastra-logger.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import { createMatrixObservability } from "../observability/mastra-observability.ts";
import {
  createMatrixSchedulesConfig,
  type ScheduleLifecycleRecord,
} from "../schedules/mastra-schedules.ts";

export interface UnifiedMastraDeps {
  config: CoreConfig;
  /**
   * Shared Mastra storage adapter (the `@mastra/pg` `PostgresStore` created by
   * the Matrix runtime and also used by `@mastra/memory`).
   */
  storage: MastraCompositeStore | PostgresStore;
  mcpHub: MatrixMCPHub;
  deployer?: IDeployer;
  observability?: ObservabilityEntrypoint;
  authProvider?: MatrixMastraAuthProvider;
  loggerBundle?: MatrixMastraLoggerBundle;
  scheduleLifecycleLog?: ScheduleLifecycleRecord[];
}

/**
 * Creates the single unified `Mastra` runtime shared across:
 * - `MastraChatEngine` (`matrixChat` agent)
 * - `MatrixWorkflowEngine` (Mastra vNext workflows registered via `mastra.addWorkflow`)
 * - `MatrixAgentNetworkEngine` (`researchAgent`, `workspaceAgent`, `writerAgent`, `networkSupervisor`)
 * - `MatrixMCPHub` (`mcpServers`)
 * - Mastra native `Observability` (`@mastra/observability` tracing + `scoreTraces`)
 * - `MatrixMastraAuthProvider` (`@mastra/core/auth` -> `server.auth`)
 * - `MatrixMastraLoggerBundle` (`@mastra/core/logger` -> `logger`, `loggerOptions`)
 * - Native `mastra.datasets`, `mastra.schedules`, `mastra.backgroundTaskManager`
 * - `@mastra/hono` (`MastraServer`) + Mastra Studio / Playground
 * - Optional `@mastra/deployer-*` (`VercelDeployer` / `CloudflareDeployer` / `NetlifyDeployer`)
 */
export function createUnifiedMastra(deps: UnifiedMastraDeps): Mastra {
  const storage = deps.storage;
  const deployer = deps.deployer;
  const observability = deps.observability ?? createMatrixObservability(deps.config);
  const loggerBundle = deps.loggerBundle ?? createMatrixMastraLogger(deps.config);
  const authProvider =
    deps.authProvider ??
    createMatrixMastraAuth({
      config: deps.config,
    });
  const { schedulesConfig } = createMatrixSchedulesConfig({
    lifecycleLog: deps.scheduleLifecycleLog,
  });
  const backgroundTasksConfig = createMatrixBackgroundTasksConfig(deps.config);

  const mastra = new Mastra({
    storage,
    ...(observability ? { observability } : {}),
    logger: loggerBundle.logger,
    loggerOptions: loggerBundle.loggerOptions,
    mcpServers: deps.mcpHub.getMastraMCPServers(),
    backgroundTasks: backgroundTasksConfig,
    schedules: schedulesConfig,
    scheduler: {
      enabled: deps.config.MASTRA_SCHEDULER_ENABLED,
      tickIntervalMs: deps.config.MASTRA_SCHEDULER_POLL_INTERVAL_MS,
    },
    ...(deployer ? { deployer } : {}),
    server: {
      host: deps.config.OMNI_HOST,
      port: deps.config.OMNI_PORT,
      apiPrefix: deps.config.MASTRA_API_PREFIX,
      ...(authProvider.isEnabled() ? { auth: authProvider } : {}),
    },
  });

  // Register Mastra's internal `__batch-scoring-traces` workflow so
  // `scoreTraces({ scorerId, targets, mastra })` and Mastra Studio's
  // trace-scoring UI work out of the box. Mastra 1.89 exposes no public API
  // for this registry — `scoreTraces()` resolves it exclusively through
  // `__getInternalWorkflow()` — so `__registerInternalWorkflow()` is the only
  // supported integration point. Re-audit on Mastra upgrades (AGENTS.md Rule 16).
  if (!mastra.__hasInternalWorkflow(scoreTracesWorkflow.id)) {
    mastra.__registerInternalWorkflow(scoreTracesWorkflow);
  }

  return mastra;
}

/**
 * Registers the specialist and supervisor agents from `MatrixAgentNetworkEngine`
 * onto the unified `Mastra` instance so they appear in Mastra Studio / Playground,
 * `@mastra/hono` `/agents` endpoints, and A2A discovery.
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
 * Playground, Dataset Experiments, and `@mastra/hono` `/scores` endpoints.
 */
export function registerScorersOnMastra(
  mastra: Mastra,
  evalsEngine: MatrixEvalsEngine,
): string[] {
  return evalsEngine.registerOnMastra(mastra);
}
