import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import {
  ApprovalDecisionRequestSchema,
  CreateSessionRequestSchema,
  SendMessageRequestSchema,
  SwitchModeRequestSchema,
} from "@matrix-agent/shared-types";
import {
  EmbeddingProvider,
  loadCoreConfig,
  MCPRegistry,
  ModelRouter,
  PgVectorStore,
  type CoreConfig,
} from "@matrix-agent/core-infra";
import { ApprovalGate } from "./approval/gate.ts";
import { MemoryBridge } from "./bridge/memory-bridge.ts";
import { SSEEventBus } from "./bus/sse-bus.ts";
import { MastraChatEngine } from "./engines/mastra-engine.ts";
import { OpenCodeV2Engine } from "./engines/opencode-engine.ts";
import { MatrixEvalsEngine } from "./evals/mastra-evals.ts";
import { MatrixAgentNetworkEngine } from "./network/mastra-network.ts";
import { MatrixRagEngine } from "./rag/mastra-rag.ts";
import { registerMastraRoutes } from "./routes/mastra-routes.ts";
import { registerWorkspaceRoutes } from "./routes/workspace-routes.ts";
import { MatrixTelemetry } from "./telemetry/mastra-telemetry.ts";
import { MatrixWorkflowEngine } from "./workflows/mastra-workflows.ts";

export interface AgentServerRuntime {
  app: Hono;
  config: CoreConfig;
  store: PgVectorStore;
  mcpRegistry: MCPRegistry;
  bus: SSEEventBus;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

function tokensMatch(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (actualBytes.length !== expectedBytes.length) return false;
  return timingSafeEqual(actualBytes, expectedBytes);
}

function expandHomePath(rawPath: string): string {
  return rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
}

export function createAgentServer(config = loadCoreConfig()): AgentServerRuntime {
  const app = new Hono();
  const embedder = new EmbeddingProvider(config);
  const store = new PgVectorStore(config.DATABASE_URL, embedder);
  const modelRouter = new ModelRouter(config);
  const mcpRegistry = new MCPRegistry({ enableAppleScripts: config.MCP_ENABLE_APPLE_SCRIPTS });
  const bus = new SSEEventBus();
  const approvalGate = new ApprovalGate(store, bus);
  const memoryBridge = new MemoryBridge(store, bus);

  const telemetry = new MatrixTelemetry(store);
  const evalsEngine = new MatrixEvalsEngine(store, telemetry);

  const workflowEngine = new MatrixWorkflowEngine({
    config,
    modelRouter,
    store,
    mcpRegistry,
  });

  const ragEngine = new MatrixRagEngine(store, {
    allowedRoots: [
      config.OPENCODE_DEFAULT_WORKSPACE,
      ...config.OMNI_RAG_ALLOWED_ROOTS.map(expandHomePath),
    ],
  });

  const networkEngine = new MatrixAgentNetworkEngine({
    modelRouter,
    store,
    mcpRegistry,
    ragEngine,
    evalsEngine,
    telemetry,
  });

  const mastraEngine = new MastraChatEngine({
    config,
    modelRouter,
    store,
    mcpRegistry,
    approvalGate,
    memoryBridge,
    bus,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    telemetry,
  });

  const opencodeEngine = new OpenCodeV2Engine({
    config,
    modelRouter,
    store,
    approvalGate,
    memoryBridge,
    bus,
  });

  const activeTurnAborts = new Map<string, AbortController>();

  // ---------------------------------------------------------------------------
  // Local API security boundary
  // ---------------------------------------------------------------------------
  const configuredToken = config.OMNI_AUTH_TOKEN?.trim() ?? "";
  const authEnabled =
    configuredToken.length > 0 && configuredToken !== PLACEHOLDER_AUTH_TOKEN;

  // Never silently expose an unauthenticated API outside the loopback interface.
  if (!isLoopbackHost(config.OMNI_HOST) && !authEnabled) {
    throw new Error(
      `Refusing to bind Matrix Agent to non-loopback host "${config.OMNI_HOST}" without a non-placeholder OMNI_AUTH_TOKEN.`,
    );
  }

  if (!authEnabled) {
    console.warn(
      "[Matrix Agent] OMNI_AUTH_TOKEN is not configured; API access is limited to loopback and allowed browser origins.",
    );
  }

  const allowedOrigins = new Set(config.OMNI_ALLOWED_ORIGINS);

  // Reject cross-origin browser traffic from unapproved origins even for simple
  // requests that would otherwise bypass CORS read restrictions.
  app.use("*", async (c, next) => {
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
      allowHeaders: ["Content-Type", "Authorization", "Last-Event-ID"],
      maxAge: 86_400,
    }),
  );

  // Bearer token guard. Required for any non-loopback bind; optional for local
  // loopback-only development (browser origins are still restricted above).
  app.use("/api/*", async (c, next) => {
    if (!authEnabled) {
      return next();
    }
    const authHeader = c.req.header("Authorization") ?? "";
    if (!tokensMatch(authHeader, `Bearer ${configuredToken}`)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  });

  // ---------------------------------------------------------------------------
  // Health & Telemetry
  // ---------------------------------------------------------------------------
  app.get("/health", async (c) => {
    const [dbHealth, mlxHealth, opencodeHealth] = await Promise.all([
      store.healthCheck(),
      modelRouter.checkLocalMLXHealth(),
      opencodeEngine.checkHealth(),
    ]);

    return c.json({
      status: dbHealth.ok ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      services: {
        postgres: dbHealth,
        mlxLocal: mlxHealth,
        opencodeV2: opencodeHealth,
        cloudGateway: modelRouter.getCloudGatewayStatus(),
        embedding: embedder.getInfo(),
        mlxModels: modelRouter.listLocalModels(),
        mlxQueue: modelRouter.mlxQueue.snapshot(),
        sseConnections: bus.activeConnectionCount(),
        mcpToolsCount: mcpRegistry.listTools().length,
      },
    });
  });

  app.get("/api/v1/models", (c) => {
    const rawMode = c.req.query("mode");
    const mode = rawMode === "code" ? "code" : "chat";
    return c.json({
      mode,
      models: modelRouter.listSelectableModels(mode),
    });
  });

  // Mount modular Mastra (Memory, Workflows, RAG, Network, Evals, OTel) & Workspace/MCP routes
  registerMastraRoutes(app, {
    store,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    telemetry,
  });
  registerWorkspaceRoutes(app, { config, mcpRegistry });

  // ---------------------------------------------------------------------------
  // Sessions & Mode Switching (Chat <-> Code)
  // ---------------------------------------------------------------------------
  app.post("/api/v1/sessions", async (c) => {
    const parsed = CreateSessionRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const normalizedTier = modelRouter.normalizeTier(parsed.data.modelTier, parsed.data.mode);
    const session = await store.createSession({
      mode: parsed.data.mode,
      title: parsed.data.title ?? (parsed.data.mode === "code" ? "Coding Session" : "Chat Session"),
      workspacePath: parsed.data.workspacePath ?? config.OPENCODE_DEFAULT_WORKSPACE,
      modelTier: normalizedTier,
    });

    bus.emit(session.id, "session.updated", { session });
    return c.json({ session }, 201);
  });

  app.get("/api/v1/sessions", async (c) => {
    const rawMode = c.req.query("mode");
    const modeFilter = rawMode === "chat" || rawMode === "code" ? rawMode : undefined;
    const sessions = await store.listSessions(50, modeFilter);
    return c.json({ sessions });
  });

  app.get("/api/v1/sessions/:id", async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const messages = await store.listMessages(session.id, 100);
    const activeStream = bus.getActiveStream(session.id);
    return c.json({ session, messages, activeStream });
  });

  app.patch("/api/v1/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: unknown;
      workspacePath?: unknown;
    };

    let updated = null;
    if (typeof body.title === "string") {
      const title = body.title.trim().slice(0, 200);
      if (!title) return c.json({ error: "Title cannot be empty" }, 400);
      updated = await store.renameSession(sessionId, title);
    }

    if (typeof body.workspacePath === "string") {
      const rawPath = body.workspacePath.trim();
      const expanded = rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
      const resolvedPath = resolve(expanded);
      if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
        return c.json({ error: `Directory does not exist: ${resolvedPath}` }, 400);
      }
      updated = await store.updateSessionWorkspace(sessionId, resolvedPath);
    }

    if (!updated) {
      return c.json({ error: "Session not found or no valid fields provided" }, 404);
    }

    bus.emit(sessionId, "session.updated", { session: updated });
    return c.json({ session: updated });
  });

  app.delete("/api/v1/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const ctrl = activeTurnAborts.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeTurnAborts.delete(sessionId);
    }

    const deleted = await store.deleteSession(sessionId);
    if (!deleted) return c.json({ error: "Session not found" }, 404);
    return c.json({ deleted: true, sessionId });
  });

  app.patch("/api/v1/sessions/:id/mode", async (c) => {
    const sessionId = c.req.param("id");
    const existing = await store.getSession(sessionId);
    if (!existing) return c.json({ error: "Session not found" }, 404);

    const parsed = SwitchModeRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    if (existing.mode !== parsed.data.mode) {
      const existingMessages = await store.countMessages(sessionId);
      if (existingMessages > 0) {
        return c.json(
          { error: "Cannot switch mode on a conversation that has already started. Please start a new session." },
          409,
        );
      }
    }

    let bridgedMemoryCount = 0;
    if (parsed.data.syncMemory && existing.mode !== parsed.data.mode) {
      const syncResult = await memoryBridge.syncOnModeSwitch(sessionId, existing.mode, parsed.data.mode);
      bridgedMemoryCount = syncResult.entriesSynced;
    }

    const updated = await store.updateSessionMode(sessionId, parsed.data.mode, parsed.data.workspacePath);
    if (!updated) return c.json({ error: "Failed to update session" }, 500);

    bus.emit(sessionId, "mode.switched", {
      from: existing.mode,
      to: updated.mode,
      bridgedMemoryCount,
    });
    bus.emit(sessionId, "session.updated", { session: updated });

    return c.json({ session: updated, bridgedMemoryCount });
  });

  // ---------------------------------------------------------------------------
  // Unified Message Dispatch (Mastra vs OpenCode V2)
  // ---------------------------------------------------------------------------
  app.post("/api/v1/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    const parsed = SendMessageRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    await store.appendMessage({
      sessionId: session.id,
      role: "user",
      mode: session.mode,
      platform: parsed.data.platform,
      content: parsed.data.content,
      metadata: parsed.data.context ? { context: parsed.data.context } : {},
    });

    const assistantMessageId = crypto.randomUUID();
    activeTurnAborts.get(session.id)?.abort();
    const abortController = new AbortController();
    activeTurnAborts.set(session.id, abortController);

    // Run engine asynchronously so responses stream over the global SSE bus to all subscribed devices
    const runner =
      session.mode === "code"
        ? opencodeEngine.handleMessage(session, parsed.data, assistantMessageId, abortController.signal)
        : mastraEngine.handleMessage(session, parsed.data, assistantMessageId, abortController.signal);

    runner
      .catch((err) => {
        if (abortController.signal.aborted) return;
        bus.emit(session.id, "error", {
          code: "ENGINE_EXECUTION_ERROR",
          message: err instanceof Error ? err.message : String(err),
          recoverable: true,
        });
      })
      .finally(() => {
        if (activeTurnAborts.get(session.id) === abortController) {
          activeTurnAborts.delete(session.id);
        }
      });

    return c.json({ accepted: true, messageId: assistantMessageId, mode: session.mode }, 202);
  });

  app.post("/api/v1/sessions/:id/abort", (c) => {
    const sessionId = c.req.param("id");
    const ctrl = activeTurnAborts.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeTurnAborts.delete(sessionId);
    }
    bus.clearActiveStream(sessionId);
    return c.json({ aborted: Boolean(ctrl) });
  });

  app.post("/api/v1/sessions/:id/truncate", async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { keepCount?: unknown };
    const keepCount =
      typeof body.keepCount === "number" && Number.isFinite(body.keepCount) && body.keepCount >= 0
        ? Math.floor(body.keepCount)
        : null;
    if (keepCount === null) {
      return c.json({ error: "Invalid keepCount" }, 400);
    }

    const ctrl = activeTurnAborts.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeTurnAborts.delete(sessionId);
    }

    const deletedCount = await store.truncateMessages(sessionId, keepCount);
    const remainingCount = await store.countMessages(sessionId);
    return c.json({ deletedCount, remainingCount });
  });

  // ---------------------------------------------------------------------------
  // High-Risk Permission Approval Endpoints
  // ---------------------------------------------------------------------------
  app.get("/api/v1/approvals/pending", async (c) => {
    const approvals = await store.listPendingApprovals();
    return c.json({ approvals });
  });

  app.post("/api/v1/approvals/:id/decision", async (c) => {
    const approvalId = c.req.param("id");
    const parsed = ApprovalDecisionRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid decision", details: parsed.error.flatten() }, 400);
    }

    const updated = await approvalGate.submitDecision(
      approvalId,
      parsed.data.decision,
      parsed.data.platform,
      parsed.data.reason,
    );

    if (!updated) return c.json({ error: "Approval request not found" }, 404);
    return c.json({ approval: updated });
  });

  // ---------------------------------------------------------------------------
  // Global & Per-Session SSE Event Streams
  // ---------------------------------------------------------------------------
  const handleSSE = (c: Context, sessionId: string | null) => {
    const lastEventId = c.req.header("Last-Event-ID") ?? null;

    return streamSSE(c, async (stream) => {
      const unsubscribe = bus.subscribe(
        sessionId,
        (event) => {
          void stream.writeSSE({
            id: event.eventId,
            event: event.type,
            data: JSON.stringify(event),
          });
        },
        lastEventId,
      );

      const sendHeartbeat = () => {
        const eventId = bus.nextEventId();
        return stream.writeSSE({
          id: eventId,
          event: "heartbeat",
          data: JSON.stringify({
            eventId,
            sessionId: sessionId ?? "global",
            timestamp: new Date().toISOString(),
            type: "heartbeat",
            payload: { activeConnections: bus.activeConnectionCount() },
          }),
        });
      };

      // Flush initial SSE frame immediately so HTTP clients resolve headers without waiting for the first interval
      await sendHeartbeat();

      const heartbeatTimer = setInterval(() => {
        void sendHeartbeat();
      }, 20_000);

      stream.onAbort(() => {
        clearInterval(heartbeatTimer);
        unsubscribe();
      });

      // Keep stream open until client disconnects
      await new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
      });
    });
  };

  app.get("/api/v1/events", (c) => handleSSE(c, null));
  app.get("/api/v1/sessions/:id/events", (c) => handleSSE(c, c.req.param("id")));

  return { app, config, store, mcpRegistry, bus };
}
