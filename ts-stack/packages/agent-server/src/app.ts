import type { Mastra } from "@mastra/core";
import type { IDeployer } from "@mastra/core/deployer";
import type { Observability } from "@mastra/observability";
import { timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { cors } from "hono/cors";
import {
  EmbeddingProvider,
  getAllowedWorkspaceRoots,
  ImageGenProvider,
  loadCoreConfig,
  ModelRouter,
  PgVectorStore,
  type CoreConfig,
} from "@matrix-agent/core-infra";
import { MatrixA2AHub } from "./a2a/mastra-a2a.ts";
import { ApprovalGate } from "./approval/gate.ts";
import {
  createMatrixMastraAuth,
  type MatrixMastraAuthProvider,
} from "./auth/mastra-auth.ts";
import { MatrixBackgroundTasksEngine } from "./background-tasks/mastra-background-tasks.ts";
import { MemoryBridge } from "./bridge/memory-bridge.ts";
import { SSEEventBus } from "./bus/sse-bus.ts";
import {
  MatrixChannelsEngine,
  MatrixWebhookChannelProvider,
} from "./channels/mastra-channels.ts";
import { MatrixDatasetsEngine } from "./datasets/mastra-datasets.ts";
import { MatrixDurableLoopEngine } from "./durable/mastra-durable-loop.ts";
import { MastraChatEngine } from "./engines/mastra-engine.ts";
import { OpenCodeV2Engine } from "./engines/opencode-engine.ts";
import { MatrixEvalsEngine } from "./evals/mastra-evals.ts";
import { MatrixGuardrailsEngine } from "./guardrails/mastra-guardrails.ts";
import { MatrixMastraHarnessEngine } from "./harness/mastra-harness.ts";
import {
  createMatrixMastraLogger,
  type MatrixMastraLoggerBundle,
} from "./logger/mastra-logger.ts";
import { createMastraDeployer } from "./mastra/deployer.ts";
import {
  createUnifiedMastra,
  registerNetworkAgentsOnMastra,
  registerScorersOnMastra,
} from "./mastra/hub.ts";
import {
  mountMastraStudioAndAdapter,
  type MastraStudioMountResult,
} from "./mastra/studio.ts";
import { MatrixMCPHub, parseExternalMCPServersEnv } from "./mcp/mastra-mcp.ts";
import { MatrixMemoryEngine } from "./memory/mastra-memory.ts";
import { LocalMlxModelManager, LocalMlxVlmManager } from "./mlx/model-manager.ts";
import { MatrixAgentNetworkEngine } from "./network/mastra-network.ts";
import { createMatrixObservability } from "./observability/mastra-observability.ts";
import { MatrixOrchestrationEngine } from "./orchestration/mastra-orchestration.ts";
import { ApnsPushService } from "./push/apns-sender.ts";
import { MatrixRagEngine } from "./rag/mastra-rag.ts";
import { MatrixSemanticEngine } from "./semantic/mastra-semantic.ts";
import { registerMastraRoutes } from "./routes/mastra-routes.ts";
import { registerMastraExtendedRoutes } from "./routes/mastra-extended-routes.ts";
import { registerCoreRoutes } from "./routes/core-routes.ts";
import { registerDiagnosticsRoutes } from "./routes/diagnostics-routes.ts";
import { registerOpenCodeRoutes } from "./routes/opencode-routes.ts";
import { registerPushRoutes } from "./routes/push-routes.ts";
import { registerWorkspaceRoutes } from "./routes/workspace-routes.ts";
import {
  MatrixSchedulesEngine,
  type ScheduleLifecycleRecord,
} from "./schedules/mastra-schedules.ts";
import {
  LOCAL_AUTH_KEYCHAIN_ACCOUNT,
  LOCAL_AUTH_KEYCHAIN_SERVICE,
  buildAllowedHostnames,
  normalizeHostHeader,
  resolveLocalAuthToken,
} from "./security/local-access.ts";
import { finalizeErroredTurn } from "./turns/finalize-errored-turn.ts";
import { createStoppedTurnFinalizer } from "./turns/finalize-stopped-turn.ts";
import { SessionBusyError, SessionTurnQueue } from "./turns/turn-queue.ts";
import { MatrixVoiceEngine } from "./voice/mastra-voice.ts";
import { MatrixEventedWorkflowsEngine } from "./workflows/mastra-evented-workflows.ts";
import { MatrixWorkflowEngine } from "./workflows/mastra-workflows.ts";
import { MatrixChatWorkspaceEngine } from "./workspace/mastra-workspace.ts";

export interface AgentServerRuntime {
  app: Hono;
  config: CoreConfig;
  store: PgVectorStore;
  mastra: Mastra;
  deployer?: IDeployer;
  mastraStudio: MastraStudioMountResult;
  /** Resolves once async server adapters (e.g. `@mastra/hono` `MastraServer.init()`) are ready. */
  ready: Promise<void>;
  memoryEngine: MatrixMemoryEngine;
  mastraEngine: MastraChatEngine;
  guardrailsEngine: MatrixGuardrailsEngine;
  /** Native Mastra `Observability` subsystem (`@mastra/observability`); undefined when disabled. */
  observability: Observability | undefined;
  datasetsEngine: MatrixDatasetsEngine;
  schedulesEngine: MatrixSchedulesEngine;
  backgroundTasksEngine: MatrixBackgroundTasksEngine;
  eventedWorkflowsEngine: MatrixEventedWorkflowsEngine;
  channelsEngine: MatrixChannelsEngine;
  authProvider: MatrixMastraAuthProvider;
  loggerBundle: MatrixMastraLoggerBundle;
  a2aHub: MatrixA2AHub;
  mcpHub: MatrixMCPHub;
  bus: SSEEventBus;
  voiceEngine: MatrixVoiceEngine;
  /** Chat-mode-only Mastra Workspace / Sandbox / Skills (`@mastra/core/workspace`). */
  chatWorkspaceEngine: MatrixChatWorkspaceEngine;
  durableLoopEngine: MatrixDurableLoopEngine;
  orchestrationEngine: MatrixOrchestrationEngine;
  semanticEngine: MatrixSemanticEngine;
  harnessEngine: MatrixMastraHarnessEngine;
  /** Validates Host, Origin, and Bearer token (header or ?token=) for WS upgrades. */
  authorizeWebSocketRequest: (req: Request) => { ok: true } | { ok: false; status: number; error: string };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function tokensMatch(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (actualBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(actualBytes, expectedBytes);
}

export function createAgentServer(config = loadCoreConfig()): AgentServerRuntime {
  const app = new Hono();
  const embedder = new EmbeddingProvider(config);
  const store = new PgVectorStore(config.DATABASE_URL, embedder);
  const modelRouter = new ModelRouter(config);
  const localModels = new LocalMlxModelManager(config.MLX_BASE_URL);
  const vlmModels = new LocalMlxVlmManager(config.MLX_VLM_BASE_URL);
  const imageGen = new ImageGenProvider(config);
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
        console.info(`[Matrix MCP] Mounted external MCP servers via @mastra/mcp: ${mounted.join(", ")}`);
      }
      for (const [serverId, err] of Object.entries(errors)) {
        console.warn(`[Matrix MCP] Failed to mount external server "${serverId}": ${err}`);
      }
    });
  }
  const bus = new SSEEventBus();
  const approvalGate = new ApprovalGate(store, bus);

  // Requests that timed out while the server was offline must not reappear as
  // pending after a restart. Do not block startup if the DB is still warming up.
  void store.expireStaleApprovals().catch(() => {});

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

  const configuredToken = config.OMNI_AUTH_TOKEN?.trim() ?? "";
  const authResolution = resolveLocalAuthToken(configuredToken);
  const authEnabled = authResolution.persisted && authResolution.token.length > 0;

  const deployer = createMastraDeployer(config);
  const observability = createMatrixObservability(config);
  const loggerBundle = createMatrixMastraLogger(config);
  const authProvider = createMatrixMastraAuth({
    config,
    token: authResolution.token,
    tokenPersisted: authResolution.persisted,
  });
  const channelProvider = new MatrixWebhookChannelProvider();
  const scheduleLifecycleLog: ScheduleLifecycleRecord[] = [];

  const mastra = createUnifiedMastra({
    config,
    storage: memoryEngine.getStorage(),
    mcpHub,
    deployer,
    observability,
    authProvider,
    loggerBundle,
    channelProvider,
    scheduleLifecycleLog,
  });
  registerScorersOnMastra(mastra, evalsEngine);

  const datasetsEngine = new MatrixDatasetsEngine({ mastra, evalsEngine });
  const schedulesEngine = new MatrixSchedulesEngine({
    mastra,
    config,
    lifecycleLog: scheduleLifecycleLog,
  });
  const backgroundTasksEngine = new MatrixBackgroundTasksEngine({
    mastra,
    config,
  });
  const eventedWorkflowsEngine = new MatrixEventedWorkflowsEngine({ mastra });
  const channelsEngine = new MatrixChannelsEngine({
    mastra,
    defaultProvider: channelProvider,
  });
  const a2aHub = new MatrixA2AHub({ mastra, config });

  const workflowEngine = new MatrixWorkflowEngine({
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
  const durableLoopEngine = new MatrixDurableLoopEngine({ mastra });
  const orchestrationEngine = new MatrixOrchestrationEngine({ mastra });
  const semanticEngine = new MatrixSemanticEngine({ mastra });
  const harnessEngine = new MatrixMastraHarnessEngine({
    basePath: config.OPENCODE_DEFAULT_WORKSPACE || process.cwd(),
    resourceId: memoryEngine.getResourceId(),
    mastra,
    storage: memoryEngine.getStorage() as unknown as NonNullable<
      ConstructorParameters<typeof MatrixMastraHarnessEngine>[0]
    >["storage"],
    memory: memoryEngine.getMemory(),
    workspace: chatWorkspaceEngine.getWorkspace(),
    openExternalUrl: async (url, browserApp) => {
      await mcpHub.invokeTool("apple.browser.open_url", {
        url,
        ...(browserApp ? { browser: browserApp } : {}),
      });
    },
  });

  const mastraEngine = new MastraChatEngine({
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
    harnessEngine,
    backgroundTasksEngine,
    mastra,
  });

  const opencodeEngine = new OpenCodeV2Engine({
    config,
    modelRouter,
    localModels,
    vlmModels,
    store,
    approvalGate,
    memoryBridge,
    bus,
  });

  // Set when delete/truncate stops a turn: the conversation is about to be
  // removed, so the partial answer must not be persisted.
  const discardPartialOnStop = new Set<string>();
  const finalizeStoppedTurn = createStoppedTurnFinalizer({
    bus,
    store,
    discardPartialOnStop,
  });

  // One engine turn per session at a time. Follow-up prompts are queued instead
  // of racing the previous turn on the same OpenCode session (which would leak
  // the previous prompt's stream into the new assistant message).
  const turns = new SessionTurnQueue({
    getSession: (sessionId) => store.getSession(sessionId),
    appendUserMessage: async (session, input) => {
      await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: session.mode,
        platform: input.platform,
        content: input.content,
        // Attachments ride inside metadata so history snapshots can render
        // them in the transcript and later turns keep the full user input.
        metadata: {
          ...(input.context ? { context: input.context } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        },
      });
    },
    runTurn: (session, input, assistantMessageId, signal) =>
      session.mode === "code"
        ? opencodeEngine.handleMessage(session, input, assistantMessageId, signal)
        : mastraEngine.handleMessage(session, input, assistantMessageId, signal),
    onTurnError: async (sessionId, err) => {
      // Persist the failed turn's partial output BEFORE the `error` event
      // clears the live snapshot, so a session switch / reload surfaces a
      // proper error card instead of an unanswered question.
      await finalizeErroredTurn({ bus, store }, sessionId, err);
      bus.emit(sessionId, "error", {
        code: "ENGINE_EXECUTION_ERROR",
        message: err instanceof Error ? err.message : String(err),
        recoverable: true,
      });
    },
    onSessionIdle: (sessionId) => finalizeStoppedTurn(sessionId),
    // Queue lifecycle: the user message of a queued turn is persisted only
    // when the turn starts executing, so clients need explicit events to keep
    // their optimistic bubble, stay "running" between turns, and clean up
    // bubbles whose turns were dropped by a stop.
    onTurnQueued: (sessionId, info) => {
      bus.emit(sessionId, "turn.queued", {
        messageId: info.messageId,
        content: info.content,
        platform: info.platform,
        position: info.position,
      });
    },
    onTurnStarted: (sessionId, info) => {
      bus.emit(sessionId, "turn.started", {
        messageId: info.messageId,
        remaining: info.remaining,
      });
    },
    onQueueCleared: (sessionId, droppedCount) => {
      bus.emit(sessionId, "turn.queue.cleared", { droppedCount });
    },
  });

  // ---------------------------------------------------------------------------
  // Local API security boundary
  // ---------------------------------------------------------------------------
  // Never silently expose an unauthenticated API outside the loopback interface.
  if (!isLoopbackHost(config.OMNI_HOST) && !authEnabled) {
    throw new Error(
      `Refusing to bind Matrix Agent to non-loopback host "${config.OMNI_HOST}" without a persisted auth token.`,
    );
  }

  if (authEnabled && authResolution.source === "generated") {
    console.info(
      `[Matrix Agent] Generated a local auth token in the macOS Keychain ` +
        `(service "${LOCAL_AUTH_KEYCHAIN_SERVICE}", account "${LOCAL_AUTH_KEYCHAIN_ACCOUNT}").`,
    );
  }
  if (!authEnabled) {
    console.warn(
      `[Matrix Agent] Could not persist an auth token to the macOS Keychain ` +
        `(${LOCAL_AUTH_KEYCHAIN_SERVICE} / ${LOCAL_AUTH_KEYCHAIN_ACCOUNT}); ` +
        `API access is limited to loopback + Host/Origin checks only.`,
    );
  }

  // DNS-rebinding defence: a malicious page resolving evil.com to 127.0.0.1
  // still sends `Host: evil.com`, so reject anything that is not loopback
  // (or the explicitly configured bind host / OMNI_ALLOWED_HOSTS entries —
  // the latter is how 0.0.0.0 + Tailscale IP access is unlocked).
  const allowedHostnames = buildAllowedHostnames(
    config.OMNI_HOST,
    config.OMNI_ALLOWED_HOSTS,
  );

  const allowedOrigins = new Set(config.OMNI_ALLOWED_ORIGINS);

  // Reject unapproved Host headers and cross-origin browser traffic. The Host
  // check runs even when `Origin` is absent, which is the DNS-rebinding case.
  app.use("*", async (c, next) => {
    const hostname = normalizeHostHeader(c.req.header("host"));
    if (!hostname || !allowedHostnames.has(hostname)) {
      return c.json({ error: "Host not allowed" }, 403);
    }

    const origin = c.req.header("Origin");
    if (origin && !allowedOrigins.has(origin)) {
      return c.json({ error: "Origin not allowed" }, 403);
    }
    return next();
  });

  app.use(
    "*",
    cors({
      origin: (origin) => (allowedOrigins.has(origin) ? origin : undefined),
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "Last-Event-ID", "x-mastra-client-type"],
      maxAge: 86_400,
    }),
  );

  // Bearer token guard for custom Matrix routes. Native MastraServer routes
  // under `{MASTRA_API_PREFIX}/*` (outside `{MASTRA_API_PREFIX}/matrix/*`) are
  // authenticated directly by Mastra's own `server.auth` (`authProvider`) when
  // enabled, avoiding duplicate token checks.
  const matrixRoutePrefix = `${config.MASTRA_API_PREFIX.replace(/\/+$/, "")}/matrix`;
  const requireBearerAuth = async (c: Parameters<Parameters<typeof app.use>[1]>[0], next: Parameters<Parameters<typeof app.use>[1]>[1]) => {
    if (!authEnabled) {
      return next();
    }
    const reqPath = c.req.path;
    if (authProvider.isPublicPath(reqPath, config.MASTRA_API_PREFIX)) {
      return next();
    }
    // Let MastraServer handle auth for native Mastra API routes when authProvider is enabled
    const isNativeMastraRoute =
      authProvider.isEnabled() &&
      (reqPath === config.MASTRA_API_PREFIX ||
        (reqPath.startsWith(`${config.MASTRA_API_PREFIX}/`) &&
          !reqPath.startsWith(`${matrixRoutePrefix}/`) &&
          reqPath !== matrixRoutePrefix));
    if (isNativeMastraRoute) {
      return next();
    }
    const authHeader = c.req.header("Authorization") ?? "";
    if (authProvider.isEnabled()) {
      const user = await authProvider.authenticateToken(
        authHeader,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        c.req.raw as any,
      );
      if (!user || !authProvider.authorizeUser(user, c.req.raw as any)) {
        return c.json({ error: "Unauthorized" }, 401);
      }
      return next();
    }
    if (!tokensMatch(authHeader, `Bearer ${authResolution.token}`)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  };
  app.use("/api/*", requireBearerAuth);
  if (config.MASTRA_API_PREFIX !== "/api" && !config.MASTRA_API_PREFIX.startsWith("/api/")) {
    app.use(config.MASTRA_API_PREFIX, requireBearerAuth);
    app.use(`${config.MASTRA_API_PREFIX}/*`, requireBearerAuth);
  }

  // ---------------------------------------------------------------------------
  // Health & Observability
  // ---------------------------------------------------------------------------
  // Custom Matrix routes live under the dynamic Mastra prefix (default
  // `/api/mastra/matrix`) instead of the deleted `/api/v1` namespace; native
  // Mastra capabilities (agents, memory, workflows, scores, datasets,
  // schedules, background-tasks, channels, a2a, logs, observability) are
  // served by the `@mastra/hono` MastraServer at `{MASTRA_API_PREFIX}/*`.
  const matrixApiBase = `${config.MASTRA_API_PREFIX}/matrix`;
  registerMastraRoutes(app, matrixApiBase, {
    store,
    memoryEngine,
    mastraEngine,
    guardrailsEngine,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    voiceEngine,
  });
  registerMastraExtendedRoutes(app, matrixApiBase, {
    memoryEngine,
    datasetsEngine,
    schedulesEngine,
    backgroundTasksEngine,
    eventedWorkflowsEngine,
    channelsEngine,
    authProvider,
    loggerBundle,
    a2aHub,
    chatWorkspaceEngine,
    durableLoopEngine,
    orchestrationEngine,
    semanticEngine,
    harnessEngine,
  });
  registerWorkspaceRoutes(app, matrixApiBase, { config, mcpHub });
  registerCoreRoutes(app, matrixApiBase, {
    config,
    embedder,
    store,
    memoryEngine,
    modelRouter,
    mcpHub,
    imageGen,
    bus,
    opencodeEngine,
    memoryBridge,
    approvalGate,
    turns,
    discardPartialOnStop,
  });
  registerOpenCodeRoutes(app, matrixApiBase, {
    config,
    store,
    opencodeEngine,
    turns,
  });
  registerPushRoutes(app, matrixApiBase, { store });
  registerDiagnosticsRoutes(app, matrixApiBase);

  // Mount @mastra/hono MastraServer (Studio UI runs standalone via `mastra studio` CLI)
  const mastraStudio = mountMastraStudioAndAdapter(app, { mastra, config });

  // ---------------------------------------------------------------------------
  // APNs push bridge
  //
  // iOS clients register their APNs device / live-activity tokens through
  // POST /api/mastra/matrix/push/device-token. While the app is foreground the SSE bus
  // drives its state directly; while suspended, this global subscriber
  // mirrors approval.requested / approval.resolved over APNs so lock-screen
  // actionable notifications and the Dynamic Island keep working.
  // ---------------------------------------------------------------------------
  const apnsPush = new ApnsPushService(config, {
    devices: () => store.listPushDevices(),
  });
  if (apnsPush.enabled) {
    bus.subscribe(null, (event) => {
      if (event.type === "approval.requested") {
        void apnsPush.notifyApprovalRequested(event.payload.request);
      } else if (event.type === "approval.resolved") {
        void apnsPush.notifyApprovalResolved(event.payload.request);
      }
    });
    console.info(
      `[Matrix Agent] APNs push bridge enabled (topic: ${config.OMNI_APNS_TOPIC}, env: ${config.OMNI_APNS_ENVIRONMENT}).`,
    );
  }

  const authorizeWebSocketRequest = (
    req: Request,
  ): { ok: true } | { ok: false; status: number; error: string } => {
    const hostname = normalizeHostHeader(req.headers.get("host") ?? undefined);
    if (!hostname || !allowedHostnames.has(hostname)) {
      return { ok: false, status: 403, error: "Host not allowed" };
    }
    const origin = req.headers.get("origin");
    if (origin && !allowedOrigins.has(origin)) {
      return { ok: false, status: 403, error: "Origin not allowed" };
    }
    if (authEnabled) {
      const authHeader = req.headers.get("authorization") ?? "";
      const url = new URL(req.url);
      const queryToken = url.searchParams.get("token") ?? "";
      const authorized = authProvider.isEnabled()
        ? authProvider.verifyTokenSync(authHeader) ||
          (queryToken.length > 0 && authProvider.verifyTokenSync(queryToken))
        : tokensMatch(authHeader, `Bearer ${authResolution.token}`) ||
          (queryToken.length > 0 && tokensMatch(queryToken, authResolution.token));
      if (!authorized) {
        return { ok: false, status: 401, error: "Unauthorized" };
      }
    }
    return { ok: true };
  };

  return {
    app,
    config,
    store,
    mastra,
    deployer,
    mastraStudio,
    ready: mastraStudio.ready,
    memoryEngine,
    mastraEngine,
    guardrailsEngine,
    observability,
    datasetsEngine,
    schedulesEngine,
    backgroundTasksEngine,
    eventedWorkflowsEngine,
    channelsEngine,
    authProvider,
    loggerBundle,
    a2aHub,
    mcpHub,
    bus,
    voiceEngine,
    chatWorkspaceEngine,
    durableLoopEngine,
    orchestrationEngine,
    semanticEngine,
    harnessEngine,
    authorizeWebSocketRequest,
  };
}
