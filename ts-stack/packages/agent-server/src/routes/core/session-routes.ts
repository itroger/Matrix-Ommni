import type { CoreConfig, MatrixPostgresStore, ModelRouter } from "@matrix-agent/core-infra";
import {
  CreateSessionRequestSchema,
  SwitchModeRequestSchema,
  UpdateSessionRequestSchema,
} from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import type { ApprovalGate } from "../../approval/gate.ts";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { QuestionGate } from "../../forms/question-gate.ts";
import type { MatrixMemoryEngine } from "../../mastra/memory/mastra-memory.ts";
import { resolveMastraThreadId } from "../../mastra/memory/memory-thread.ts";
import type { OpenCodeV2Engine } from "../../opencode/execution/engine.ts";
import type { MemoryBridge } from "../../opencode/session/memory-bridge.ts";
import { SessionBusyError, type SessionTurnQueue } from "../../turns/turn-queue.ts";
import { readJsonBody } from "../request-validation.ts";
import { directoryExists, type SessionWorkspaceBoundary } from "./session-helpers.ts";

export interface SessionRoutesDeps {
  config: CoreConfig;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  modelRouter: ModelRouter;
  bus: SSEEventBus;
  opencodeEngine: OpenCodeV2Engine;
  memoryBridge: MemoryBridge;
  approvalGate: ApprovalGate;
  questionGate: QuestionGate;
  turns: SessionTurnQueue;
  discardPartialOnStop: Set<string>;
  workspace: SessionWorkspaceBoundary;
}

/** Session CRUD and Chat <-> Code mode switching. */
export function registerSessionRoutes(app: Hono, basePath: string, deps: SessionRoutesDeps): void {
  const {
    config,
    store,
    memoryEngine,
    modelRouter,
    bus,
    opencodeEngine,
    memoryBridge,
    approvalGate,
    questionGate,
    turns,
    discardPartialOnStop,
    workspace,
  } = deps;
  const openCodeEnabled = config.OPENCODE_ENABLED !== false;

  app.post(`${basePath}/sessions`, async (c) => {
    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = CreateSessionRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const normalizedTier = modelRouter.normalizeTier(parsed.data.modelTier);

    let workspacePath: string | null = null;
    if (typeof parsed.data.workspacePath === "string" && parsed.data.workspacePath.trim()) {
      const resolved = workspace.resolveSessionWorkspace(parsed.data.workspacePath);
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

  app.get(`${basePath}/sessions`, async (c) => {
    const rawMode = c.req.query("mode");
    const modeFilter = rawMode === "chat" || rawMode === "code" ? rawMode : undefined;
    const sessions = await store.listSessions(50, modeFilter);
    return c.json({ sessions });
  });

  app.get(`${basePath}/sessions/:id`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const rawLimit = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(Math.max(Math.floor(rawLimit), 1), 200)
      : 100;
    const beforeCreatedAt = c.req.query("beforeCreatedAt")?.trim() || undefined;
    const beforeId = c.req.query("beforeId")?.trim() || undefined;
    const messages = await store.listMessages(
      session.id,
      limit,
      beforeCreatedAt ? { beforeCreatedAt, beforeId } : undefined,
    );
    const activeStream = bus.getActiveStream(session.id);
    // Queued prompts are also mirrored in memory; clients re-create their
    // optimistic bubbles from this snapshot after a refresh or SSE reconnect.
    const queuedTurns = turns.queuedSnapshot(session.id);
    return c.json({ session, messages, activeStream, queuedTurns });
  });

  app.patch(`${basePath}/sessions/:id`, async (c) => {
    const sessionId = c.req.param("id");
    const parsed = UpdateSessionRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    const { title, workspacePath } = parsed.data;

    let updated = null;
    if (title !== undefined) {
      updated = await store.renameSession(sessionId, title);
      if (updated) {
        if (openCodeEnabled) await opencodeEngine.syncSessionTitle(updated, title);
        await memoryEngine?.syncThreadTitle(resolveMastraThreadId(updated), title).catch(() => {});
      }
    }

    if (workspacePath !== undefined) {
      const resolvedPath = workspace.resolveSessionWorkspace(workspacePath);
      if (!resolvedPath) {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
      if (!directoryExists(resolvedPath)) {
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

  app.delete(`${basePath}/sessions/:id`, async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    const discardsPartial = !discardPartialOnStop.has(sessionId);
    discardPartialOnStop.add(sessionId);
    try {
      const { value: deleted } = await turns.runExclusive(sessionId, async () => {
        approvalGate.forgetSession(sessionId);
        questionGate.forgetSession(sessionId);
        const removed = await store.deleteSession(sessionId);
        if (openCodeEnabled && removed && session) {
          await opencodeEngine.removeRemoteSession(session);
        }
        if (removed && memoryEngine) {
          const threadId = session ? resolveMastraThreadId(session) : sessionId;
          if (typeof memoryEngine.deleteThread === "function") {
            await memoryEngine.deleteThread(threadId);
          } else {
            const existing = await memoryEngine.memory
              .getThreadById({ threadId, resourceId: memoryEngine.resourceId })
              .catch(() => null);
            if (existing) {
              await memoryEngine.memory.deleteThread(threadId).catch(() => {});
            }
          }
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

  app.patch(`${basePath}/sessions/:id/mode`, async (c) => {
    const sessionId = c.req.param("id");
    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);

    const parsed = SwitchModeRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    let switchedWorkspacePath: string | undefined;
    if (typeof parsed.data.workspacePath === "string" && parsed.data.workspacePath.trim()) {
      const resolved = workspace.resolveSessionWorkspace(parsed.data.workspacePath);
      if (!resolved) {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
      switchedWorkspacePath = resolved;
    }

    const existingBeforeLock = await store.getSession(sessionId);
    if (!existingBeforeLock) return c.json({ error: "Session not found" }, 404);

    if (
      existingBeforeLock.mode !== parsed.data.mode &&
      (turns.hasPendingTurns(sessionId) || turns.isStopping(sessionId))
    ) {
      // Reject only while a turn is in flight: the MemoryBridge exists precisely
      // to digest the existing conversation when switching modes mid-session,
      // so prior messages must not block the switch.
      return c.json(
        {
          error:
            "Cannot switch mode while a turn is in flight. Wait for it to finish or stop it first.",
          code: "SESSION_BUSY",
        },
        409,
      );
    }

    try {
      const { value } = await turns.runExclusive(sessionId, async () => {
        const existing = await store.getSession(sessionId);
        if (!existing) return { status: 404 as const };

        let bridgedMemoryCount = 0;
        if (parsed.data.syncMemory && existing.mode !== parsed.data.mode) {
          const syncResult = await memoryBridge.syncOnModeSwitch(
            sessionId,
            existing.mode,
            parsed.data.mode,
          );
          // `bridgedMemoryCount` reports actual bridge writes for this switch;
          // `memory.synced.entriesSynced` remains the cross-mode context read count.
          bridgedMemoryCount = syncResult.writtenEntries;
        }

        const updated = await store.updateSessionMode(
          sessionId,
          parsed.data.mode,
          switchedWorkspacePath,
        );
        if (!updated) return { status: 500 as const };

        bus.emit(sessionId, "mode.switched", {
          from: existing.mode,
          to: updated.mode,
          bridgedMemoryCount,
        });
        bus.emit(sessionId, "session.updated", { session: updated });

        return { status: 200 as const, session: updated, bridgedMemoryCount };
      });

      if (value.status === 404) return c.json({ error: "Session not found" }, 404);
      if (value.status === 500) return c.json({ error: "Failed to update session" }, 500);
      return c.json({ session: value.session, bridgedMemoryCount: value.bridgedMemoryCount });
    } catch (err) {
      if (err instanceof SessionBusyError) {
        return c.json(
          {
            error:
              "Cannot switch mode while a turn is in flight. Wait for it to finish or stop it first.",
            code: "SESSION_BUSY",
          },
          409,
        );
      }
      throw err;
    }
  });
}
