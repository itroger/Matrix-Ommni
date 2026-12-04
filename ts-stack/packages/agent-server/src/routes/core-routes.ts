import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  ApprovalDecisionRequestSchema,
  CreateSessionRequestSchema,
  SendMessageRequestSchema,
  SwitchModeRequestSchema,
} from "@matrix-agent/shared-types";
import type {
  CoreConfig,
  EmbeddingProvider,
  MCPRegistry,
  ModelRouter,
  PgVectorStore,
} from "@matrix-agent/core-infra";
import {
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { OpenCodeV2Engine } from "../engines/opencode-engine.ts";
import { SessionBusyError, type SessionTurnQueue } from "../turns/turn-queue.ts";

export interface CoreRoutesDeps {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  store: PgVectorStore;
  modelRouter: ModelRouter;
  mcpRegistry: MCPRegistry;
  bus: SSEEventBus;
  opencodeEngine: OpenCodeV2Engine;
  memoryBridge: MemoryBridge;
  approvalGate: ApprovalGate;
  turns: SessionTurnQueue;
  /** Set while delete/truncate is stopping a turn, so partial output is discarded. */
  discardPartialOnStop: Set<string>;
}

/**
 * Core HTTP API: health/models, sessions, mode switching, message dispatch,
 * forms, approvals and SSE. Kept out of `app.ts` so the server entrypoint only
 * owns wiring and the security boundary.
 */
export function registerCoreRoutes(app: Hono, deps: CoreRoutesDeps): void {
  const {
    config,
    embedder,
    store,
    modelRouter,
    mcpRegistry,
    bus,
    opencodeEngine,
    memoryBridge,
    approvalGate,
    turns,
    discardPartialOnStop,
  } = deps;

  // Session workspaces must live inside the same roots as the workspace
  // browser (OMNI_WORKSPACE_ROOTS, defaulting to $HOME). Without this, a
  // client could point Code mode at arbitrary directories like / or /etc.
  const allowedRoots = getAllowedWorkspaceRoots(config);
  const configuredDefaultWorkspace = resolve(config.OPENCODE_DEFAULT_WORKSPACE);
  const defaultWorkspace = isInsideAllowedRoots(
    allowedRoots,
    configuredDefaultWorkspace,
  )
    ? configuredDefaultWorkspace
    : allowedRoots[0]!;

  /** Resolves a client-supplied workspace path or returns a 403-safe null. */
  const resolveSessionWorkspace = (rawPath: string): string | null =>
    resolveWorkspacePathInsideRoots(allowedRoots, rawPath);

  // ---------------------------------------------------------------------------
  // Health & Models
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

  // ---------------------------------------------------------------------------
  // OpenCode Forms (question / permission prompts)
  // ---------------------------------------------------------------------------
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

  // ---------------------------------------------------------------------------
  // Sessions & Mode Switching (Chat <-> Code)
  // ---------------------------------------------------------------------------
  app.post("/api/v1/sessions", async (c) => {
    const parsed = CreateSessionRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const normalizedTier = modelRouter.normalizeTier(parsed.data.modelTier, parsed.data.mode);

    let workspacePath = defaultWorkspace;
    if (typeof parsed.data.workspacePath === "string" && parsed.data.workspacePath.trim()) {
      const resolved = resolveSessionWorkspace(parsed.data.workspacePath);
      if (!resolved) {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
      workspacePath = resolved;
    }

    const session = await store.createSession({
      mode: parsed.data.mode,
      title: parsed.data.title ?? (parsed.data.mode === "code" ? "Coding Session" : "Chat Session"),
      workspacePath,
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

    if (typeof body.workspacePath === "string" && body.workspacePath.trim()) {
      const resolvedPath = resolveSessionWorkspace(body.workspacePath);
      if (!resolvedPath) {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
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
          {
            error:
              "Cannot switch mode on a conversation that has already started. Please start a new session.",
          },
          409,
        );
      }
    }

    let bridgedMemoryCount = 0;
    if (parsed.data.syncMemory && existing.mode !== parsed.data.mode) {
      const syncResult = await memoryBridge.syncOnModeSwitch(
        sessionId,
        existing.mode,
        parsed.data.mode,
      );
      bridgedMemoryCount = syncResult.entriesSynced;
    }

    let switchedWorkspacePath: string | undefined;
    if (typeof parsed.data.workspacePath === "string" && parsed.data.workspacePath.trim()) {
      const resolved = resolveSessionWorkspace(parsed.data.workspacePath);
      if (!resolved) {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
      switchedWorkspacePath = resolved;
    }

    const updated = await store.updateSessionMode(
      sessionId,
      parsed.data.mode,
      switchedWorkspacePath,
    );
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
    // "Stop then immediately regenerate" should not surface SESSION_BUSY: give
    // an in-flight stop a moment to finish before rejecting the message.
    try {
      await turns.waitForStopToSettle(session.id);
    } catch {
      // Stop never settled; fall through so enqueue's own check rejects it.
    }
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

      // Flush the initial SSE frame immediately so HTTP clients resolve headers
      // without waiting for the first heartbeat interval.
      await sendHeartbeat();

      const heartbeatTimer = setInterval(() => {
        void sendHeartbeat();
      }, 20_000);

      stream.onAbort(() => {
        clearInterval(heartbeatTimer);
        unsubscribe();
      });

      // Keep the stream open until the client disconnects.
      await new Promise<void>((resolveStream) => {
        stream.onAbort(() => resolveStream());
      });
    });
  };

  app.get("/api/v1/events", (c) => handleSSE(c, null));
  app.get("/api/v1/sessions/:id/events", (c) => handleSSE(c, c.req.param("id")));
}
