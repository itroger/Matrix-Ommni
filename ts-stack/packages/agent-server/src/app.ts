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
import { LocalMlxModelManager } from "./mlx/model-manager.ts";
import { MatrixAgentNetworkEngine } from "./network/mastra-network.ts";
import { MatrixRagEngine } from "./rag/mastra-rag.ts";
import { registerMastraRoutes } from "./routes/mastra-routes.ts";
import { registerWorkspaceRoutes } from "./routes/workspace-routes.ts";
import { MatrixTelemetry } from "./telemetry/mastra-telemetry.ts";
import { SessionBusyError, SessionTurnQueue } from "./turns/turn-queue.ts";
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
  const localModels = new LocalMlxModelManager();
  const mcpRegistry = new MCPRegistry({ enableAppleScripts: config.MCP_ENABLE_APPLE_SCRIPTS });
  const bus = new SSEEventBus();
  const approvalGate = new ApprovalGate(store, bus);
  const memoryBridge = new MemoryBridge(store, bus);

  // Requests that timed out while the server was offline must not reappear as
  // pending after a restart. Do not block startup if the DB is still warming up.
  void store.expireStaleApprovals().catch(() => {});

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
    localModels,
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
    localModels,
    store,
    approvalGate,
    memoryBridge,
    bus,
  });

  // Set when delete/truncate stops a turn: the conversation is about to be
  // removed, so the partial answer must not be persisted.
  const discardPartialOnStop = new Set<string>();

  /**
   * Called by `SessionTurnQueue` whenever a running turn is stopped (abort,
   * delete, truncate). DeepSeek turns can run for minutes while reasoning and
   * calling tools; without this, aborting left the UI with an unanswered
   * question and other devices stuck on a stream that never settled.
   */
  const finalizeStoppedTurn = async (sessionId: string): Promise<void> => {
    try {
      const snapshot = bus.getActiveStream(sessionId);
      if (snapshot && !discardPartialOnStop.has(sessionId)) {
        const hasPartial =
          snapshot.content.trim().length > 0 ||
          snapshot.reasoning.trim().length > 0 ||
          snapshot.tools.length > 0;
        if (hasPartial) {
          const session = await store.getSession(sessionId);
          if (session) {
            const content = snapshot.content;
            const modelId = snapshot.modelId ?? "unknown";
            const completedAt = new Date().toISOString();
            const finalizedTools = snapshot.tools.map((tool) =>
              tool.status === "running"
                ? {
                    ...tool,
                    status: "error" as const,
                    result: tool.result ?? "用户中断或未收到工具结果",
                    completedAt,
                  }
                : tool,
            );
            const parts = [
              ...(snapshot.reasoning
                ? [
                    {
                      kind: "reasoning" as const,
                      partId: `${snapshot.messageId}:interrupted-reasoning`,
                      text: snapshot.reasoning,
                    },
                  ]
                : []),
              ...finalizedTools.map((tool) => ({
                kind: "tool" as const,
                partId: tool.callId,
                callId: tool.callId,
                toolName: tool.toolName,
                args: tool.args,
                status: tool.status,
                ...(tool.result !== undefined ? { result: tool.result } : {}),
                startedAt: tool.startedAt,
                ...(tool.completedAt ? { completedAt: tool.completedAt } : {}),
              })),
              ...(content
                ? [
                    {
                      kind: "text" as const,
                      partId: `${snapshot.messageId}:interrupted-text`,
                      text: content,
                    },
                  ]
                : []),
            ];
            await store.appendMessage({
              sessionId,
              role: "assistant",
              mode: session.mode,
              content,
              metadata: {
                engine: snapshot.engine,
                modelId,
                interrupted: true,
                ...(parts.length ? { parts, partsVersion: 1 } : {}),
                ...(snapshot.reasoning ? { reasoning: snapshot.reasoning } : {}),
                ...(finalizedTools.length ? { tools: finalizedTools } : {}),
                ...(snapshot.diffs.length ? { diffs: snapshot.diffs } : {}),
              },
            });
            bus.emit(sessionId, "message.completed", {
              messageId: snapshot.messageId,
              content,
              engine: snapshot.engine,
              modelId,
              interrupted: true,
              ...(parts.length ? { parts } : {}),
              ...(snapshot.reasoning ? { reasoning: snapshot.reasoning } : {}),
            });
          }
        }
      }
    } catch {
      // Best-effort: abort/delete must still release the session if the DB is
      // unavailable or the session vanished mid-flight.
    } finally {
      bus.clearActiveStream(sessionId);
    }
  };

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
        metadata: input.context ? { context: input.context } : {},
      });
    },
    runTurn: (session, input, assistantMessageId, signal) =>
      session.mode === "code"
        ? opencodeEngine.handleMessage(session, input, assistantMessageId, signal)
        : mastraEngine.handleMessage(session, input, assistantMessageId, signal),
    onTurnError: (sessionId, err) => {
      bus.emit(sessionId, "error", {
        code: "ENGINE_EXECUTION_ERROR",
        message: err instanceof Error ? err.message : String(err),
        recoverable: true,
      });
    },
    onSessionIdle: (sessionId) => finalizeStoppedTurn(sessionId),
  });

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
        cloud: modelRouter.getCloudStatus(),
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

  // OpenCode-native MCP servers (Code mode). The Matrix MCP registry below is
  // intentionally Chat-only; Code mode tools live inside OpenCode.
  app.get("/api/v1/opencode/mcp", async (c) => {
    const workspace = c.req.query("workspace")?.trim() || undefined;
    const servers = await opencodeEngine.listMcpServers(workspace);
    return c.json({ servers });
  });

  app.get("/api/v1/sessions/:id/forms", async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const forms = await opencodeEngine.listForms(session);
    return c.json({ forms });
  });

  app.post("/api/v1/sessions/:id/forms/:formId/reply", async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { answer?: unknown };
    if (!body.answer || typeof body.answer !== "object" || Array.isArray(body.answer)) {
      return c.json({ error: "Invalid answer" }, 400);
    }
    await opencodeEngine.replyForm(
      session,
      c.req.param("formId"),
      body.answer as Record<string, string | number | boolean | string[]>,
    );
    return c.json({ replied: true });
  });

  app.post("/api/v1/sessions/:id/forms/:formId/cancel", async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { message?: unknown };
    await opencodeEngine.cancelForm(
      session,
      c.req.param("formId"),
      typeof body.message === "string" ? body.message : undefined,
    );
    return c.json({ cancelled: true });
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
      if (updated) {
        await opencodeEngine.syncSessionTitle(updated, title);
      }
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
    const session = await store.getSession(sessionId);
    const discardsPartial = !discardPartialOnStop.has(sessionId);
    discardPartialOnStop.add(sessionId);
    try {
      const { value: deleted } = await turns.runExclusive(sessionId, async () => {
        approvalGate.forgetSession(sessionId);
        const removed = await store.deleteSession(sessionId);
        if (removed && session) {
          await opencodeEngine.removeRemoteSession(session);
        }
        return removed;
      });
      if (!deleted) return c.json({ error: "Session not found" }, 404);
      return c.json({ deleted: true, sessionId });
    } catch (err) {
      if (err instanceof SessionBusyError) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }
      throw err;
    } finally {
      if (discardsPartial) discardPartialOnStop.delete(sessionId);
    }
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
      const hasPendingTurns = turns.hasPendingTurns(sessionId) || turns.isStopping(sessionId);
      if (existingMessages > 0 || hasPendingTurns) {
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

    const assistantMessageId = crypto.randomUUID();
    if (!turns.enqueue(session.id, parsed.data, assistantMessageId)) {
      return c.json(
        { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
        409,
      );
    }

    return c.json({ accepted: true, messageId: assistantMessageId, mode: session.mode }, 202);
  });

  app.post("/api/v1/sessions/:id/abort", async (c) => {
    try {
      const aborted = await turns.abort(c.req.param("id"));
      return c.json({ aborted });
    } catch (err) {
      if (err instanceof SessionBusyError) {
        return c.json(
          { error: "Session is already being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }
      throw err;
    }
  });

  app.post("/api/v1/sessions/:id/truncate", async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as {
      keepCount?: unknown;
      restoreFiles?: unknown;
    };
    const keepCount =
      typeof body.keepCount === "number" && Number.isFinite(body.keepCount) && body.keepCount >= 0
        ? Math.floor(body.keepCount)
        : null;
    if (keepCount === null) {
      return c.json({ error: "Invalid keepCount" }, 400);
    }
    const restoreFiles =
      typeof body.restoreFiles === "boolean" ? body.restoreFiles : config.OPENCODE_REVERT_FILES;

    const discardsPartial = !discardPartialOnStop.has(sessionId);
    discardPartialOnStop.add(sessionId);
    try {
      const { value } = await turns.runExclusive(sessionId, async () => {
        // Keep OpenCode's remote conversation in sync with the Matrix history:
        // a withdrawn user turn must disappear from the model's context too.
        const all = await store.listMessages(sessionId, 1000);
        const kept = all.slice(0, keepCount);
        const keepUserTurns = kept.filter((message) => message.role === "user").length;
        const remoteRevert =
          session.mode === "code"
            ? await opencodeEngine.revertRemoteToUserTurnCount(
                session,
                keepUserTurns,
                restoreFiles,
              )
            : { reverted: false };
        if (remoteRevert.error) {
          console.warn(
            `[Matrix Agent] OpenCode revert failed for session ${sessionId}: ${remoteRevert.error}`,
          );
        }

        const deletedCount = await store.truncateMessages(sessionId, keepCount);
        const remainingCount = await store.countMessages(sessionId);
        return { deletedCount, remainingCount, remoteRevert };
      });
      return c.json(value);
    } catch (err) {
      if (err instanceof SessionBusyError) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }
      throw err;
    } finally {
      if (discardsPartial) discardPartialOnStop.delete(sessionId);
    }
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
          // Never advertise a heartbeat as the SSE `id`. Heartbeats are not
          // stored in the replay ring buffer, so a client resuming with that
          // id would fail the exact-id lookup and replay nothing.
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
