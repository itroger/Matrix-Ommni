import type { Mastra } from "@mastra/core";
import type { IDeployer } from "@mastra/core/deployer";
import type { Observability } from "@mastra/observability";
import {
  type CoreConfig,
  loadCoreConfig,
  type MatrixPostgresStore,
} from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { SSEEventBus } from "./bus/sse-bus.ts";
import type { MastraChatEngine } from "./engines/mastra-engine.ts";
import type { MatrixMastraAuthProvider } from "./mastra/auth/mastra-auth.ts";
import type { MatrixMastraLoggerBundle } from "./mastra/logger/mastra-logger.ts";
import type { MatrixMCPHub } from "./mastra/mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "./mastra/memory/mastra-memory.ts";
import type { MatrixGuardrailsEngine } from "./mastra/processors/mastra-guardrails.ts";
import { type MastraStudioMountResult, mountMastraStudioAndAdapter } from "./mastra/studio.ts";
import type { MatrixVoiceEngine } from "./mastra/voice/mastra-voice.ts";
import {
  assertApprovedOpenCodeWorkspace,
  withProjectWrite,
} from "./mastra/workspace/coding-policy.ts";
import type { MatrixChatWorkspaceEngine } from "./mastra/workspace/mastra-workspace.ts";
import { ApnsPushService } from "./push/apns-sender.ts";
import { registerAssetRoutes } from "./routes/asset-routes.ts";
import { registerCapabilityRoutes } from "./routes/capability-routes.ts";
import { registerCoreRoutes } from "./routes/core-routes.ts";
import { registerDiagnosticsRoutes } from "./routes/diagnostics-routes.ts";
import { registerMastraRoutes } from "./routes/mastra-routes.ts";
import { registerOpenCodeRoutes } from "./routes/opencode-routes.ts";
import { registerPushRoutes } from "./routes/push-routes.ts";
import { registerWorkspaceRoutes } from "./routes/workspace-routes.ts";
import { createMatrixRuntime } from "./runtime.ts";
import {
  buildAllowedHostnames,
  LOCAL_AUTH_KEYCHAIN_ACCOUNT,
  LOCAL_AUTH_KEYCHAIN_SERVICE,
  normalizeHostHeader,
} from "./security/local-access.ts";
import { finalizeErroredTurn } from "./turns/finalize-errored-turn.ts";
import { createStoppedTurnFinalizer } from "./turns/finalize-stopped-turn.ts";
import { intentToMessageRequest, type TurnIntent, turnIntentMode } from "./turns/intent.ts";
import { SessionTurnQueue } from "./turns/turn-queue.ts";
import { recoverTurnIntent } from "./turns/turn-queue-durable.ts";

export interface AgentServerRuntime {
  app: Hono;
  config: CoreConfig;
  store: MatrixPostgresStore;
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
  authProvider: MatrixMastraAuthProvider;
  loggerBundle: MatrixMastraLoggerBundle;
  mcpHub: MatrixMCPHub;
  bus: SSEEventBus;
  turns: SessionTurnQueue;
  voiceEngine: MatrixVoiceEngine;
  /** Chat-mode-only Mastra Workspace / Sandbox / Skills (`@mastra/core/workspace`). */
  chatWorkspaceEngine: MatrixChatWorkspaceEngine;
  /** Validates Host, Origin, and Bearer token (header or ?token=) for WS upgrades. */
  authorizeWebSocketRequest: (
    req: Request,
  ) => { ok: true } | { ok: false; status: number; error: string };
  /** Releases all HTTP-server-owned and Matrix runtime resources. */
  close: () => Promise<void>;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export function createAgentServer(initialConfig = loadCoreConfig()): AgentServerRuntime {
  const runtime = createMatrixRuntime(initialConfig);
  const {
    config,
    store,
    mastra,
    mastraEngine,
    guardrailsEngine,
    observability,
    authProvider,
    loggerBundle,
    mcpHub,
    bus,
    memoryEngine,
    voiceEngine,
    chatWorkspaceEngine,
    opencodeEngine,
    memoryBridge,
    approvalGate,
    authResolution,
  } = runtime;

  const app = new Hono();

  // Set when delete/truncate stops a turn: the conversation is about to be
  // removed, so the partial answer must not be persisted.
  const discardPartialOnStop = new Set<string>();
  const finalizeStoppedTurn = createStoppedTurnFinalizer({
    bus,
    store,
    discardPartialOnStop,
  });

  // One engine turn per session at a time. All task kinds (ordinary messages,
  // OpenCode commands, and skill resumes) share this durable FIFO queue. The
  // serializable `TurnIntent` is persisted with the user message BEFORE HTTP
  // 202 is returned, so accepted tasks survive server restarts without racing
  // the active turn or Mastra memory updates.
  const buildUserMessageMetadata = (
    intent: TurnIntent,
    turnId: string,
    turnState: "queued" | "running",
    options?: { enqueuedAt?: string; clientRequestId?: string },
  ): Record<string, unknown> => {
    const clientRequestId =
      options?.clientRequestId ?? (intent.kind === "message" ? intent.clientRequestId : undefined);
    const base = {
      turnId,
      turnState,
      ...(options?.enqueuedAt ? { enqueuedAt: options.enqueuedAt } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
      turnIntent: intent,
    };
    if (intent.kind === "message") {
      return {
        engine: "mastra",
        ...base,
        turnMode: intent.turnMode ?? "chat",
        ...(intent.modelTier ? { modelTier: intent.modelTier } : {}),
        ...(intent.localModelId ? { localModelId: intent.localModelId } : {}),
        ...(intent.cloudModelId ? { cloudModelId: intent.cloudModelId } : {}),
        ...(intent.context ? { context: intent.context } : {}),
        ...(intent.attachments?.length ? { attachments: intent.attachments } : {}),
      };
    }
    if (intent.kind === "opencode.command") {
      return {
        engine: "opencode",
        ...base,
        executionScope: "persistent",
        opencodeCommand: { name: intent.command.name, text: intent.command.text },
        ...(intent.context ? { context: intent.context } : {}),
        ...(intent.attachments?.length ? { attachments: intent.attachments } : {}),
      };
    }
    return {
      engine: "opencode",
      ...base,
      executionScope: "persistent",
      opencodeSkill: { id: intent.skill.id, resume: true },
    };
  };

  const turns = new SessionTurnQueue({
    getSession: (sessionId) => store.getSession(sessionId),
    validateTurnIntent: (session, intent) => {
      if (intent.kind === "opencode.command" || intent.kind === "opencode.skill") {
        assertApprovedOpenCodeWorkspace(config, session, intent.approvedWorkspaceRoot);
      }
    },
    appendUserMessage: async (session, intent, turnId) => {
      await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: turnIntentMode(intent),
        platform: intent.platform,
        content: intent.content,
        metadata: buildUserMessageMetadata(intent, turnId, "running"),
      });
    },
    persistQueuedMessage: async (session, intent, turnId, clientRequestId, options) => {
      const persisted = await store.appendMessage({
        sessionId: session.id,
        role: "user",
        mode: turnIntentMode(intent),
        platform: intent.platform,
        content: intent.content,
        metadata: buildUserMessageMetadata(intent, turnId, "queued", {
          // Stamped synchronously at admission before any DB await, so restart
          // recovery restores arrival FIFO even if inserts completed out of order.
          enqueuedAt: options?.enqueuedAt ?? new Date().toISOString(),
          clientRequestId,
        }),
      });
      return { id: persisted.id };
    },
    markTurnState: async (messageId, state, extraMetadata) => {
      await store.updateMessageMetadata(
        messageId,
        {
          turnState: state,
          ...(extraMetadata ?? {}),
        },
        // Queued prompts are persisted at enqueue time (before the active
        // turn's assistant reply is written). Refresh createdAt when the turn
        // starts so GET /sessions/:id orders history by execution order.
        { touchCreatedAt: state === "running" },
      );
    },
    dropQueuedMessages: async (sessionId, messageIds) => {
      await store.deleteMessagesByIds(sessionId, messageIds);
    },
    findByClientRequestId: async (sessionId, clientRequestId) => {
      const found = await store.findMessageByClientRequestId(sessionId, clientRequestId);
      if (!found) return null;
      const turnId =
        typeof found.metadata?.turnId === "string" && found.metadata.turnId.length > 0
          ? found.metadata.turnId
          : found.id;
      return { turnId, messageId: found.id, intent: recoverTurnIntent(found) };
    },
    listPendingTurnMessages: () => store.listPendingTurnMessages(),
    recordInterruptedTurn: async (sessionId, userMessage, turnId, info) => {
      const alreadyHasAssistant = await store.hasAssistantMessageForTurn(sessionId, turnId);
      if (alreadyHasAssistant) return;
      const engine = userMessage.metadata?.engine === "opencode" ? "opencode" : "mastra";
      const interruptedAt = info?.interruptedAt ?? new Date().toISOString();
      const reason = info?.reason ?? "server_restart";
      const workspaceRejected = reason === "workspace_approval_invalid";
      await store.appendMessage({
        sessionId,
        role: "assistant",
        mode: userMessage.mode,
        content: "",
        metadata: {
          engine,
          ...(engine === "opencode" ? { executionScope: "persistent" } : {}),
          turnId,
          interrupted: !workspaceRejected,
          interruptedReason: reason,
          interruptedAt,
          sideEffectsPossible: info?.sideEffectsPossible ?? false,
          autoResumeBlocked: info?.autoResumeBlocked ?? true,
          recoverable: true,
          error: workspaceRejected
            ? {
                type: "workspace_approval_invalid",
                message:
                  "工作区已在任务排队期间发生变化或授权范围失效，已拒绝自动执行；请重新发起任务并重新审批工作区。",
              }
            : {
                type: "server_restart",
                message: "服务重启导致该轮对话中断，可点击重新生成以继续。",
              },
        },
      });
    },
    runTurn: (session, intent, assistantMessageId, signal) => {
      if (intent.kind === "message") {
        const input = intentToMessageRequest(intent);
        const mode = turnIntentMode(intent);
        if (mode === "code" && !session.workspacePath) throw new Error("请先选择项目工作区");
        return mastraEngine.handleMessage(
          { ...session, mode },
          input,
          assistantMessageId,
          signal,
          opencodeEngine,
        );
      }
      if (intent.kind === "opencode.command") {
        const root = assertApprovedOpenCodeWorkspace(config, session, intent.approvedWorkspaceRoot);
        return withProjectWrite(root, signal, () =>
          opencodeEngine.handleCommand(
            { ...session, workspacePath: root },
            intent.command,
            assistantMessageId,
            signal,
          ),
        );
      }
      const root = assertApprovedOpenCodeWorkspace(config, session, intent.approvedWorkspaceRoot);
      return withProjectWrite(root, signal, () =>
        opencodeEngine.handleSkillResume(
          { ...session, workspacePath: root },
          intent.skill,
          assistantMessageId,
          signal,
        ),
      );
    },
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
    onSessionIdle: (sessionId, messageId) => finalizeStoppedTurn(sessionId, messageId),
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
    onQueueCleared: (sessionId, droppedCount, info) => {
      bus.emit(sessionId, "turn.queue.cleared", {
        droppedCount,
        ...(info?.messageId ? { messageId: info.messageId } : {}),
        ...(typeof info?.remaining === "number" ? { remaining: info.remaining } : {}),
      });
    },
  });

  // ---------------------------------------------------------------------------
  // Local API security boundary
  // ---------------------------------------------------------------------------
  // Never silently expose an unauthenticated API outside the loopback interface.
  if (!isLoopbackHost(config.OMNI_HOST) && !authProvider.isEnabled()) {
    void runtime.close();
    throw new Error(
      `Refusing to bind Matrix Agent to non-loopback host "${config.OMNI_HOST}" without enabled bearer authentication (check OMNI_AUTH_TOKEN / MASTRA_AUTH_ENABLED).`,
    );
  }

  const tokenPersisted = authResolution.persisted && authResolution.token.length > 0;
  if (tokenPersisted && authResolution.source === "generated") {
    console.info(
      `[Matrix Agent] Generated a local auth token in the macOS Keychain ` +
        `(service "${LOCAL_AUTH_KEYCHAIN_SERVICE}", account "${LOCAL_AUTH_KEYCHAIN_ACCOUNT}").`,
    );
  }
  if (!tokenPersisted) {
    console.warn(
      `[Matrix Agent] Could not persist an auth token to the macOS Keychain ` +
        `(${LOCAL_AUTH_KEYCHAIN_SERVICE} / ${LOCAL_AUTH_KEYCHAIN_ACCOUNT}); ` +
        `API access is limited to loopback + Host/Origin checks only.`,
    );
  } else if (!authProvider.isEnabled()) {
    console.warn(
      `[Matrix Agent] MASTRA_AUTH_ENABLED=false; local bearer authentication is disabled.`,
    );
  }

  // DNS-rebinding defence: a malicious page resolving evil.com to 127.0.0.1
  // still sends `Host: evil.com`, so reject anything that is not loopback
  // (or the explicitly configured bind host / OMNI_ALLOWED_HOSTS entries —
  // the latter is how 0.0.0.0 + Tailscale IP access is unlocked).
  const allowedHostnames = buildAllowedHostnames(config.OMNI_HOST, config.OMNI_ALLOWED_HOSTS);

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
      allowHeaders: [
        "Content-Type",
        "Authorization",
        "Last-Event-ID",
        "Idempotency-Key",
        "x-mastra-client-type",
      ],
      maxAge: 86_400,
    }),
  );

  // Bearer token guard for custom Matrix routes. Native MastraServer routes
  // under `{MASTRA_API_PREFIX}/*` (outside `{MASTRA_API_PREFIX}/matrix/*`) are
  // authenticated directly by Mastra's own `server.auth` (`authProvider`) when
  // enabled, avoiding duplicate token checks.
  const matrixRoutePrefix = `${config.MASTRA_API_PREFIX.replace(/\/+$/, "")}/matrix`;
  const requireBearerAuth = async (
    c: Parameters<Parameters<typeof app.use>[1]>[0],
    next: Parameters<Parameters<typeof app.use>[1]>[1],
  ) => {
    if (!authProvider.isEnabled()) {
      return next();
    }
    const reqPath = c.req.path;
    if (authProvider.isPublicPath(reqPath, config.MASTRA_API_PREFIX)) {
      return next();
    }
    // Let MastraServer handle auth for native Mastra API routes when authProvider is enabled
    const isNativeMastraRoute =
      reqPath === config.MASTRA_API_PREFIX ||
      (reqPath.startsWith(`${config.MASTRA_API_PREFIX}/`) &&
        !reqPath.startsWith(`${matrixRoutePrefix}/`) &&
        reqPath !== matrixRoutePrefix);
    if (isNativeMastraRoute) {
      return next();
    }
    const authHeader = c.req.header("Authorization") ?? "";
    const isAssetGet = c.req.method === "GET" && reqPath.startsWith(`${matrixRoutePrefix}/assets/`);
    const queryToken = isAssetGet ? (c.req.query("token") ?? "") : "";
    const tokenInput = authHeader || (queryToken ? `Bearer ${queryToken}` : "");
    const user = await authProvider.authenticateToken(
      tokenInput,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      c.req.raw as any,
    );
    if (!user || !authProvider.authorizeUser(user, c.req.raw as any)) {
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
    config,
    ragEngine: runtime.ragEngine,
    networkEngine: runtime.networkEngine,
    evalsEngine: runtime.evalsEngine,
    voiceEngine,
  });
  registerWorkspaceRoutes(app, matrixApiBase, { config, mcpHub, chatWorkspaceEngine, mastra });
  registerCoreRoutes(app, matrixApiBase, {
    config,
    embedder: runtime.embedder,
    store,
    memoryEngine,
    modelRouter: runtime.modelRouter,
    mcpHub,
    imageGen: runtime.imageGen,
    bus,
    opencodeEngine,
    memoryBridge,
    approvalGate,
    turns,
    discardPartialOnStop,
  });
  registerCapabilityRoutes(app, matrixApiBase, config, opencodeEngine);
  registerOpenCodeRoutes(app, matrixApiBase, {
    config,
    store,
    opencodeEngine,
    turns,
    approvalGate,
  });
  registerPushRoutes(app, matrixApiBase, { store });
  registerAssetRoutes(app, matrixApiBase);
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
    if (authProvider.isEnabled()) {
      const authHeader = req.headers.get("authorization") ?? "";
      const url = new URL(req.url);
      const queryToken = url.searchParams.get("token") ?? "";
      const authorized =
        authProvider.verifyTokenSync(authHeader) ||
        (queryToken.length > 0 && authProvider.verifyTokenSync(queryToken));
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
    get deployer() {
      return runtime.deployer;
    },
    mastraStudio,
    ready: Promise.all([mastraStudio.ready, runtime.ready]).then(() => undefined),
    memoryEngine,
    mastraEngine,
    guardrailsEngine,
    observability,
    authProvider,
    loggerBundle,
    mcpHub,
    bus,
    turns,
    voiceEngine,
    chatWorkspaceEngine,
    authorizeWebSocketRequest,
    close: () => runtime.close(),
  };
}
