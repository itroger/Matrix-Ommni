import {
  EmbeddingProvider,
  getAllowedWorkspaceRoots,
  ImageGenProvider,
  loadCoreConfig,
  ModelRouter,
  MatrixPostgresStore,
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
import { MatrixVoiceEngine } from "../voice/mastra-voice.ts";
import { MatrixEventedWorkflowsEngine } from "../workflows/mastra-evented-workflows.ts";
import { MatrixWorkflowEngine } from "../workflows/mastra-workflows.ts";
import { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";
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
  const store = new MatrixPostgresStore(config.DATABASE_URL, embedder);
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
  const memoryEngine = new MatrixMemoryEngine({
    config,
    embedder,
    modelRouter,
    pool: store.getPool(),
  });
  const memoryBridge = new MemoryBridge(store, bus, memoryEngine);
  const evalsEngine = new MatrixEvalsEngine({ modelRouter });
  const guardrailsEngine = new MatrixGuardrailsEngine({ config, modelRouter });
  const voiceEngine = new MatrixVoiceEngine({ config });

  const mastra = createUnifiedMastra({
    config,
    storage: memoryEngine.getStorage(),
    mcpHub,
  });
  registerScorersOnMastra(mastra, evalsEngine);
  new MatrixDatasetsEngine({ mastra, evalsEngine });
  new MatrixSchedulesEngine({ mastra, config });
  const backgroundTasksEngine = new MatrixBackgroundTasksEngine({ mastra, config });
  new MatrixEventedWorkflowsEngine({ mastra });
  new MatrixA2AHub({ mastra, config });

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
    vectorStore: memoryEngine.getVectorStore(),
  });
  backgroundTasksEngine.registerDefaultExecutors({
    workflowEngine,
    ragEngine,
    mcpHub,
  });
  const networkEngine = new MatrixAgentNetworkEngine({
    modelRouter,
    store,
    memoryEngine,
    mcpHub,
    ragEngine,
    evalsEngine,
  });
  registerNetworkAgentsOnMastra(mastra, networkEngine);

  const chatWorkspaceEngine = new MatrixChatWorkspaceEngine({ config });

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
    voiceEngine,
    chatWorkspaceEngine,
    backgroundTasksEngine,
    mastra,
  });

  return mastra;
}

export const mastra = bootstrapStandaloneMastra();
