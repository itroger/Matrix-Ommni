import {
  EmbeddingProvider,
  getAllowedWorkspaceRoots,
  ImageGenProvider,
  loadCoreConfig,
  ModelRouter,
  MatrixPostgresStore,
} from "@matrix-agent/core-infra";
import { ApprovalGate } from "../approval/gate.ts";
import { registerMatrixBackgroundExecutors } from "../background-tasks/mastra-background-tasks.ts";
import { SSEEventBus } from "../bus/sse-bus.ts";
import { MastraChatEngine } from "../engines/mastra-engine.ts";
import { MatrixEvalsEngine } from "../evals/mastra-evals.ts";
import { MatrixGuardrailsEngine } from "../guardrails/mastra-guardrails.ts";
import { MatrixMCPHub, parseExternalMCPServersEnv } from "../mcp/mastra-mcp.ts";
import { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import { LocalMlxModelManager, LocalMlxVlmManager } from "../mlx/model-manager.ts";
import { MatrixAgentNetworkEngine } from "../network/mastra-network.ts";
import { MatrixRagEngine } from "../rag/mastra-rag.ts";
import { MatrixVoiceEngine } from "../voice/mastra-voice.ts";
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
  const modelRouter = new ModelRouter(config);
  const embedder = new EmbeddingProvider(config, modelRouter.mlxQueue);
  const store = new MatrixPostgresStore(config.DATABASE_URL, embedder);
  const localModels = new LocalMlxModelManager(config.MLX_BASE_URL);
  const vlmModels = new LocalMlxVlmManager(config.MLX_VLM_BASE_URL);
  const imageGen = new ImageGenProvider(config, modelRouter.mlxQueue);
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
  const evalsEngine = new MatrixEvalsEngine({ modelRouter });
  const guardrailsEngine = new MatrixGuardrailsEngine({ config, modelRouter });
  const voiceEngine = new MatrixVoiceEngine({ config });

  const mastra = createUnifiedMastra({
    config,
    storage: memoryEngine.getStorage(),
    mcpHub,
  });
  registerScorersOnMastra(mastra, evalsEngine);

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
  const backgroundTaskTools = registerMatrixBackgroundExecutors(mastra, {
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
    bus,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    guardrailsEngine,
    voiceEngine,
    chatWorkspaceEngine,
    backgroundTaskTools,
    mastra,
  });

  return mastra;
}

export const mastra = bootstrapStandaloneMastra();
