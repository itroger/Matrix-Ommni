import {
  EmbeddingProvider,
  getAllowedWorkspaceRoots,
  ImageGenProvider,
  loadCoreConfig,
  ModelRouter,
  PgVectorStore,
} from "@matrix-agent/core-infra";
import { MatrixA2AHub } from "../a2a/mastra-a2a.ts";
import { ApprovalGate } from "../approval/gate.ts";
import { MatrixBackgroundTasksEngine } from "../background-tasks/mastra-background-tasks.ts";
import { MemoryBridge } from "../bridge/memory-bridge.ts";
import { SSEEventBus } from "../bus/sse-bus.ts";
import { MatrixDatasetsEngine } from "../datasets/mastra-datasets.ts";
import { MastraChatEngine } from "../engines/mastra-engine.ts";
import { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import { MatrixGuardrailsEngine } from "../guardrails/mastra-guardrails.ts";
import { MatrixMCPHub, parseExternalMCPServersEnv } from "../mcp/mastra-mcp.ts";
import { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import { MatrixRagEngine } from "../rag/mastra-rag.ts";
import { MatrixSchedulesEngine } from "../schedules/mastra-schedules.ts";
import { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";
import { MatrixVoiceEngine } from "../voice/mastra-voice.ts";
import { MatrixEventedWorkflowsEngine } from "../workflows/mastra-evented-workflows.ts";
import { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";
import {
  createUnifiedMastra,
  registerNetworkAgentsOnMastra,
  registerScorersOnMastra,
} from "./hub.ts";

/**
 * Canonical Mastra CLI & `@mastra/deployer-*` entry point (`src/mastra/index.ts`).
 *
 * Used by:
 * - `mastra dev --dir src/mastra` (standalone Mastra dev server + Studio)
 * - `mastra build --dir src/mastra` (builds bundle via configured `MASTRA_DEPLOYER`:
 *   `VercelDeployer` / `CloudflareDeployer` / `NetlifyDeployer` or standalone output)
 *
 * The self-built Matrix Agent Hono server (`src/app.ts`) creates the exact same
 * unified `Mastra` graph via `createUnifiedMastra()` and mounts it through
 * `@mastra/hono`'s `MastraServer` without duplicating DB pools or MCP servers.
 */
function bootstrapStandaloneMastra() {
  const config = loadCoreConfig();
  const embedder = new EmbeddingProvider(config);
  const store = new PgVectorStore(config.DATABASE_URL, embedder);
  const modelRouter = new ModelRouter(config);
  const localModels = new LocalMlxModelManager(config.MLX_BASE_URL);
  const vlmModels = new LocalMlxVlmManager(config.MLX_VLM_BASE_URL);
  const imageGen = new ImageGenProvider(config);
  const mcpHub = new MatrixMCPHub({
    enableAppleScripts: config.MCP_ENABLE_APPLE_SCRIPTS,
    allowedWorkspaceRoots: getAllowedWorkspaceRoots(config),
    imageGen,
    externalServers: parseExternalMCPServersEnv(config.MCP_SERVERS_JSON),
  });
  const bus = new SSEEventBus();
  const approvalGate = new ApprovalGate(store, bus);
  const telemetry = new MatrixTelemetry(store);
  const memoryEngine = new MatrixMemoryEngine({
    config,
    embedder,
    modelRouter,
    telemetry,
  });
  const memoryBridge = new MemoryBridge(store, bus, memoryEngine);
  const evalsEngine = new MatrixEvalsEngine({ store, telemetry, modelRouter });
  const guardrailsEngine = new MatrixGuardrailsEngine({ config, modelRouter, telemetry });
  const voiceEngine = new MatrixVoiceEngine({ config, modelRouter, telemetry });

  const mastra = createUnifiedMastra({
    config,
    storage: memoryEngine.getStorage(),
    mcpHub,
    telemetry,
  });
  registerScorersOnMastra(mastra, evalsEngine);
  new MatrixDatasetsEngine({ mastra, evalsEngine, telemetry });
  new MatrixSchedulesEngine({ mastra, config, telemetry });
  new MatrixBackgroundTasksEngine({ mastra, config, telemetry });
  new MatrixEventedWorkflowsEngine({ mastra, telemetry });
  new MatrixA2AHub({ mastra, config, telemetry });

  const workflowEngine = new MatrixWorkflowEngine({
    config,
    modelRouter,
    store,
    memoryEngine,
    mcpHub,
    mastra,
  });
  const ragEngine = new MatrixRagEngine(store, {
    allowedRoots: getAllowedWorkspaceRoots(config),
    embedder,
    modelRouter,
    telemetry,
  });
  const networkEngine = new MatrixAgentNetworkEngine({
    modelRouter,
    store,
    memoryEngine,
    mcpHub,
    ragEngine,
    evalsEngine,
    telemetry,
  });
  registerNetworkAgentsOnMastra(mastra, networkEngine);

  new MastraChatEngine({
    config,
    modelRouter,
    localModels,
    vlmModels,
    store,
    memoryEngine,
    mcpHub,
    approvalGate,
    memoryBridge,
    bus,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    guardrailsEngine,
    telemetry,
    voiceEngine,
    mastra,
  });

  return mastra;
}

export const mastra = bootstrapStandaloneMastra();
