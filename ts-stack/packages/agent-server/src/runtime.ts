import type { Mastra } from "@mastra/core";
import type { IDeployer } from "@mastra/core/deployer";
import type { Observability } from "@mastra/observability";
import {
  type CoreConfig,
  EmbeddingProvider,
  getAllowedWorkspaceRoots,
  ImageGenProvider,
  loadCoreConfig,
  localModelProvider,
  MatrixPostgresStore,
  ModelRouter,
  type RagSearchResult,
} from "@matrix-agent/core-infra";
import { ApprovalGate } from "./approval/gate.ts";
import { SSEEventBus } from "./bus/sse-bus.ts";
import { MastraChatEngine } from "./engines/mastra-engine.ts";
import { QuestionGate } from "./forms/question-gate.ts";
import {
  createMatrixMastraAuth,
  type MatrixMastraAuthProvider,
} from "./mastra/auth/mastra-auth.ts";
import { registerMatrixBackgroundExecutors } from "./mastra/background-tasks/mastra-background-tasks.ts";
import { createMastraDeployer } from "./mastra/deployer.ts";
import { MatrixEvalsEngine } from "./mastra/evals/mastra-evals.ts";
import {
  createUnifiedMastra,
  registerNetworkAgentsOnMastra,
  registerScorersOnMastra,
} from "./mastra/hub.ts";
import {
  createMatrixMastraLogger,
  type MatrixMastraLoggerBundle,
} from "./mastra/logger/mastra-logger.ts";
import { MatrixMCPHub, parseExternalMCPServersEnv } from "./mastra/mcp/mastra-mcp.ts";
import {
  createMatrixMastraStorage,
  createMatrixPgVector,
  MatrixMemoryEngine,
} from "./mastra/memory/mastra-memory.ts";
import { MatrixAgentNetworkEngine } from "./mastra/network/mastra-network.ts";
import { createMatrixObservability } from "./mastra/observability/mastra-observability.ts";
import { MatrixGuardrailsEngine } from "./mastra/processors/mastra-guardrails.ts";
import { MatrixRagEngine } from "./mastra/rag/mastra-rag.ts";
import { searchPgVectorLexical } from "./mastra/rag/rag-lexical-pg.ts";
import type { ScheduleLifecycleRecord } from "./mastra/schedules/mastra-schedules.ts";
import { MatrixVoiceEngine } from "./mastra/voice/mastra-voice.ts";
import { registerMatrixWorkflows } from "./mastra/workflows/register.ts";
import { MatrixChatWorkspaceEngine } from "./mastra/workspace/mastra-workspace.ts";
import { LocalMlxModelManager, LocalMlxVlmManager } from "./mlx/model-manager.ts";
import { OpenCodeV2Engine } from "./opencode/execution/engine.ts";
import { MemoryBridge } from "./opencode/session/memory-bridge.ts";
import { type LocalAuthResolution, resolveLocalAuthToken } from "./security/local-access.ts";

/**
 * Shared Mastra dependency graph used by both entry points:
 * - `src/app.ts` (self-built Bun + Hono server / `@mastra/hono` adapter)
 * - `src/mastra/index.ts` (Mastra CLI dev/build entry point)
 *
 * Each entry point must obtain its Mastra instance and engines from
 * `createMatrixRuntime()`; no entry point may construct a second Mastra runtime
 * or duplicate these dependencies.
 */
export interface MatrixRuntime {
  config: CoreConfig;
  modelRouter: ModelRouter;
  embedder: EmbeddingProvider;
  store: MatrixPostgresStore;
  localModels: LocalMlxModelManager;
  vlmModels: LocalMlxVlmManager;
  imageGen: ImageGenProvider;
  mcpHub: MatrixMCPHub;
  bus: SSEEventBus;
  approvalGate: ApprovalGate;
  questionGate: QuestionGate;
  memoryEngine: MatrixMemoryEngine;
  memoryBridge: MemoryBridge;
  evalsEngine: MatrixEvalsEngine;
  guardrailsEngine: MatrixGuardrailsEngine;
  voiceEngine: MatrixVoiceEngine;
  observability: Observability | undefined;
  loggerBundle: MatrixMastraLoggerBundle;
  authProvider: MatrixMastraAuthProvider;
  authResolution: LocalAuthResolution;
  scheduleLifecycleLog: ScheduleLifecycleRecord[];
  mastra: Mastra;
  ragEngine: MatrixRagEngine;
  backgroundTaskTools: string[];
  networkEngine: MatrixAgentNetworkEngine;
  chatWorkspaceEngine: MatrixChatWorkspaceEngine;
  mastraEngine: MastraChatEngine;
  opencodeEngine: OpenCodeV2Engine;
  readonly deployer: IDeployer | undefined;
  /** Resolves once async adapters (deployer resolution) are ready. */
  ready: Promise<void>;
  /** Idempotently releases every resource owned by this runtime. */
  close: () => Promise<void>;
}

export function createMatrixRuntime(config: CoreConfig = loadCoreConfig()): MatrixRuntime {
  const modelRouter = new ModelRouter(config);
  // Warm cached provider `/models` capability profiles in the background; all
  // callers keep synchronous conservative fallbacks until metadata arrives.
  for (const modelId of new Set([...config.MLX_MODELS, config.MLX_DEFAULT_MODEL])) {
    const provider = localModelProvider(config, modelId);
    void modelRouter.getModelProfile(provider, modelId).catch(() => {});
  }
  if (modelRouter.getCloudStatus().configured) {
    void modelRouter.getModelProfile("deepseek", config.DEEPSEEK_MODEL).catch(() => {});
  }
  const embedder = new EmbeddingProvider(config, modelRouter.mlxQueue);
  const store = new MatrixPostgresStore(config.DATABASE_URL, embedder);
  const localModels = new LocalMlxModelManager(config.MLX_BASE_URL);
  const vlmModels = new LocalMlxVlmManager(config.MLX_VLM_BASE_URL);
  modelRouter.mlxQueue.prepareWorkload = (kind, budget, requestedMb) =>
    modelRouter.registry.prepare(kind, budget, requestedMb, (released) => {
      if (released === "llm") localModels.markUnloaded();
      if (released === "vlm") vlmModels.markUnloaded();
    });
  // Weight swaps happen inside the hardware queue, immediately before each
  // real local inference call (never while waiting for approval or tools).
  modelRouter.setLocalModelLoader(async (resolved, signal) => {
    if (resolved.provider === "mlx-vlm") {
      await vlmModels.ensureLoaded(resolved.modelId, { signal });
    } else {
      await localModels.ensureLoaded(resolved.modelId, { signal });
    }
  });
  const imageGen = new ImageGenProvider(config, modelRouter.mlxQueue);
  const externalServers = parseExternalMCPServersEnv(config.MCP_SERVERS_JSON);
  const mcpHub = new MatrixMCPHub({
    enableAppleScripts: config.MCP_ENABLE_APPLE_SCRIPTS,
    // Builtin filesystem tools (git.status) share the same OMNI_WORKSPACE_ROOTS
    // boundary as the workspace browser and RAG ingestion; omitting this would
    // let the model inspect repositories anywhere on disk.
    allowedWorkspaceRoots: getAllowedWorkspaceRoots(config),
    // Local FLUX 3 image generation (infra/mlx-imagegen on :8082). Registered
    // unconditionally: the tools surface a clear error when the service is down.
    imageGen,
    externalServers,
  });
  if (externalServers.length > 0) {
    void mcpHub.connectConfiguredServers().then(({ mounted, errors }) => {
      if (mounted.length > 0) {
        console.info(
          `[Matrix MCP] Mounted external MCP servers via @mastra/mcp: ${mounted.join(", ")}`,
        );
      }
      for (const [serverId, err] of Object.entries(errors)) {
        console.warn(`[Matrix MCP] Failed to mount external server "${serverId}": ${err}`);
      }
    });
  }
  const bus = new SSEEventBus();
  const approvalGate = new ApprovalGate(store, bus);
  const questionGate = new QuestionGate(bus);

  // Requests that timed out while the server was offline must not reappear as
  // pending after a restart. Do not block startup if the DB is still warming up.
  void store.expireStaleApprovals().catch(() => {});

  // One shared `@mastra/pg` storage + vector instance per runtime; injected into
  // `@mastra/memory`, the unified `Mastra` instance, and RAG to avoid duplicate
  // pools and adapters.
  const storage = createMatrixMastraStorage(config, store.getPool());
  const vector = createMatrixPgVector(config);
  const memoryEngine = new MatrixMemoryEngine({
    config,
    embedder,
    modelRouter,
    pool: store.getPool(),
    storage,
    vector,
  });
  const memoryBridge = new MemoryBridge(store, bus, memoryEngine);
  const evalsEngine = new MatrixEvalsEngine({
    modelRouter,
    backgroundEnabled: config.EVAL_BACKGROUND_ENABLED,
    localJudgeMaxConcurrency: config.EVAL_LOCAL_JUDGE_MAX_CONCURRENCY,
    localJudgeMinIntervalMs: config.EVAL_LOCAL_JUDGE_MIN_INTERVAL_MS,
    judgeMaxInputChars: config.EVAL_JUDGE_MAX_INPUT_CHARS,
    backgroundMaxLlmMetrics: config.EVAL_BACKGROUND_MAX_LLM_METRICS,
  });
  const guardrailsEngine = new MatrixGuardrailsEngine({ config, modelRouter });
  const voiceEngine = new MatrixVoiceEngine({ config });

  const configuredToken = config.OMNI_AUTH_TOKEN?.trim() ?? "";
  const authResolution = resolveLocalAuthToken(configuredToken);
  const tokenPersisted = authResolution.persisted && authResolution.token.length > 0;

  // Cloud deployers are loaded lazily only when MASTRA_DEPLOYER !== "none" so
  // default local Bun + Hono startup never imports cloud bundler packages.
  let resolvedDeployer: IDeployer | undefined;
  const deployerReady =
    config.MASTRA_DEPLOYER !== "none"
      ? createMastraDeployer(config).then((d) => {
          resolvedDeployer = d;
        })
      : Promise.resolve();
  const observability = createMatrixObservability(config);
  const loggerBundle = createMatrixMastraLogger(config);
  const authProvider = createMatrixMastraAuth({
    config,
    token: authResolution.token,
    tokenPersisted,
  });
  const scheduleLifecycleLog: ScheduleLifecycleRecord[] = [];

  const mastra = createUnifiedMastra({
    config,
    storage,
    mcpHub,
    observability,
    authProvider,
    loggerBundle,
    scheduleLifecycleLog,
  });
  registerScorersOnMastra(mastra, evalsEngine);

  registerMatrixWorkflows({
    config,
    modelRouter,
    store,
    memoryEngine,
    mcpHub,
    mastra,
  });

  // RAG ingestion must be bounded by the exact same roots as the workspace
  // browser (`OMNI_WORKSPACE_ROOTS`, defaulting to `$HOME`). A separate RAG
  // allowlist would let the RAG ingest endpoint vectorize files the rest of the
  // server refuses to read.
  const ragEngine: MatrixRagEngine = new MatrixRagEngine(store, {
    allowedRoots: getAllowedWorkspaceRoots(config),
    embedder,
    modelRouter,
    vectorStore: vector,
    // True dual-path retrieval: dense `@mastra/rag` vector search + independent
    // PostgreSQL lexical search over the same `@mastra/pg` chunk metadata.
    lexicalSearch: (args): Promise<RagSearchResult[]> =>
      searchPgVectorLexical({
        pool: vector.pool,
        indexName: ragEngine.getIndexName(),
        ...args,
      }),
  });
  const ragReady = ragEngine.ensureReady().catch((err) => {
    console.warn(
      `[Matrix RAG] Failed to ensure vector index at boot: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  const backgroundTaskTools = registerMatrixBackgroundExecutors(mastra, {
    ragEngine,
    mcpHub,
  });

  const networkEngine = new MatrixAgentNetworkEngine({
    modelRouter,
    memoryEngine,
    mcpHub,
    ragEngine,
    evalsEngine,
  });
  registerNetworkAgentsOnMastra(mastra, networkEngine);

  const chatWorkspaceEngine = new MatrixChatWorkspaceEngine({ config });

  const mastraEngine = new MastraChatEngine({
    config,
    modelRouter,
    localModels,
    vlmModels,
    store,
    memoryEngine,
    mcpHub,
    approvalGate,
    questionGate,
    bus,
    ragEngine,
    networkEngine,
    evalsEngine,
    guardrailsEngine,
    voiceEngine,
    chatWorkspaceEngine,
    backgroundTaskTools,
    mastra,
  });

  const opencodeEngine = new OpenCodeV2Engine({
    config,
    modelRouter,
    store,
    approvalGate,
    memoryBridge,
    bus,
  });

  if (config.OPENCODE_ENABLED && config.OPENCODE_AUTOSTART) {
    // Optional coding support must not delay Matrix startup.
    void opencodeEngine.checkHealth().then((health) => {
      if (!health.ok) console.warn("[OpenCode] Startup failed:", health.error);
    });
  }

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (!closePromise) {
      closePromise = (async () => {
        const resources: Array<[string, () => Promise<unknown> | undefined]> = [
          ["mastra workers", () => mastra.stopWorkers()],
          ["chat workspace", () => chatWorkspaceEngine.destroy()],
          ["background task manager", () => mastra.backgroundTaskManager?.shutdown()],
          ["observability", () => observability?.shutdown()],
          ["MCP hub", () => mcpHub.closeAll()],
          ["memory engine", () => memoryEngine.close()],
          ["postgres store", () => store.close()],
        ];
        for (const [label, release] of resources) {
          try {
            await release();
          } catch (err) {
            console.warn(
              `[Matrix Runtime] Failed to close ${label}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      })();
    }
    return closePromise;
  };

  return {
    config,
    modelRouter,
    embedder,
    store,
    localModels,
    vlmModels,
    imageGen,
    mcpHub,
    bus,
    approvalGate,
    questionGate,
    memoryEngine,
    memoryBridge,
    evalsEngine,
    guardrailsEngine,
    voiceEngine,
    observability,
    loggerBundle,
    authProvider,
    authResolution,
    scheduleLifecycleLog,
    mastra,
    ragEngine,
    backgroundTaskTools,
    networkEngine,
    chatWorkspaceEngine,
    mastraEngine,
    opencodeEngine,
    get deployer() {
      return resolvedDeployer;
    },
    ready: Promise.all([deployerReady, ragReady]).then(() => undefined),
    close,
  };
}
