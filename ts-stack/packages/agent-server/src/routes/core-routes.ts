import { existsSync, statSync } from "node:fs";
import { routeTurn } from "../turns/intent.ts";
import { projectRoot, withProjectWrite } from "../workspace/coding-policy.ts";
import { resolve } from "node:path";
import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import {
  ApprovalDecisionRequestSchema,
  CancelFormRequestSchema,
  CreateSessionRequestSchema,
  FormReplyRequestSchema,
  SendMessageRequestSchema,
  SwitchModeRequestSchema,
  TruncateSessionRequestSchema,
  UpdateSessionRequestSchema,
} from "@matrix-agent/shared-types";
import type {
  CoreConfig,
  EmbeddingProvider,
  ImageGenProvider,
  ModelRouter,
  MatrixPostgresStore,
} from "@matrix-agent/core-infra";
import {
  expandUserPath,
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../approval/gate.ts";
import type { MemoryBridge } from "../bridge/memory-bridge.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { OpenCodeV2Engine } from "../engines/opencode-engine.ts";
import { planTranscriptTruncationSync } from "../engines/opencode-session-sync.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import { SessionBusyError, type SessionTurnQueue } from "../turns/turn-queue.ts";

export interface CoreRoutesDeps {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  modelRouter: ModelRouter;
  mcpHub: MatrixMCPHub;
  imageGen: ImageGenProvider;
  bus: SSEEventBus;
  opencodeEngine: OpenCodeV2Engine;
  memoryBridge: MemoryBridge;
  approvalGate: ApprovalGate;
  turns: SessionTurnQueue;
  /** Set while delete/truncate is stopping a turn, so partial output is discarded. */
  discardPartialOnStop: Set<string>;
}

const MAX_MESSAGE_CONTENT_LENGTH = 500_000;
const MAX_ATTACHMENT_BASE64_LENGTH = 15 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BASE64_LENGTH = 30 * 1024 * 1024;
const SAFE_MIME_REGEX =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

async function readJsonBody(c: Context): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

/**
 * Core HTTP API: health/models, sessions, mode switching, message dispatch,
 * forms, approvals and SSE. Kept out of `app.ts` so the server entrypoint only
 * owns wiring and the security boundary.
 *
 * All non-health endpoints live under the dynamic `basePath` prefix (default
 * `/api/mastra/matrix`, derived from `MASTRA_API_PREFIX`); `GET /health`
 * stays at the root.
 */
export function registerCoreRoutes(app: Hono, basePath: string, deps: CoreRoutesDeps): void {
  const {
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
  } = deps;

  const openCodeEnabled = config.OPENCODE_ENABLED !== false;
  if (!openCodeEnabled) {
    for (const path of ["opencode/mcp", "sessions/:id/forms", "sessions/:id/forms/*"]) {
      app.all(`${basePath}/${path}`, (c) => c.json({ error: "OpenCode disabled" }, 503));
    }
  }

  // Session workspaces must live inside the same roots as the workspace
  // browser (OMNI_WORKSPACE_ROOTS, defaulting to $HOME). Without this, a
  // client could point Code mode at arbitrary directories like / or /etc.
  const allowedRoots = getAllowedWorkspaceRoots(config);
  const configuredDefaultWorkspace = resolve(expandUserPath(config.OPENCODE_DEFAULT_WORKSPACE));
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
    const [dbHealth, mlxHealth, vlmHealth, opencodeHealth, imageGenHealth, opencodeMcpServers] =
      await Promise.all([
        store.healthCheck(),
        modelRouter.checkLocalMLXHealth(),
        modelRouter.checkLocalVLMHealth(),
        openCodeEnabled ? opencodeEngine.checkHealth() : { ok: false, error: "OpenCode disabled" },
        imageGen.checkHealth(),
        // Best-effort: listMcpServers already swallows errors and returns [].
        // Scoped to the default workspace so the count matches what clients
        // see on ${basePath}/opencode/mcp without a workspace param.
        openCodeEnabled ? opencodeEngine.listMcpServers(defaultWorkspace) : [],
      ]);

    return c.json({
      status: dbHealth.ok ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      services: {
        postgres: dbHealth,
        mlxLocal: mlxHealth,
        mlxVlm: vlmHealth,
        opencodeV2: opencodeHealth,
        cloud: modelRouter.getCloudStatus(),
        embedding: embedder.getInfo(),
        imageGen: imageGenHealth,
        mlxModels: modelRouter.listLocalModels(),
        mlxQueue: modelRouter.mlxQueue.snapshot(),
        sseConnections: bus.activeConnectionCount(),
        // 口径: MCP 数 = Matrix Chat 注册表工具数 + OpenCode MCP 服务器数.
        // OpenCode's SDK does not expose per-server tool counts, so each
        // connected OpenCode server counts as one entry — matching what the
        // web sidebar badge shows in Code mode (one summary per server).
        mcpToolsCount: mcpHub.listTools().length + opencodeMcpServers.length,
      },
    });
  });

  app.get(`${basePath}/models`, async (c) => {
    const rawMode = c.req.query("mode");
    const mode = rawMode === "code" ? "code" : "chat";
    const models = modelRouter.listSelectableModels(mode);
    const profiles = Object.fromEntries(
      models.map((model) => [
        model.modelId,
        model.provider === "deepseek"
          ? modelRouter.getConfiguredModelProfile("deepseek", model.modelId)
          : modelRouter.getConfiguredModelProfile(
              model.modelId === config.MLX_VLM_MODEL ? "mlx-vlm" : "mlx",
              model.modelId,
            ),
      ]),
    );
    return c.json({
      mode,
      models,
      profiles,
    });
  });

  // OpenCode-native MCP servers (Code mode). The Matrix MCP registry below is
  // intentionally Chat-only; Code mode tools live inside OpenCode.
  app.get(`${basePath}/opencode/mcp`, async (c) => {
    const rawWorkspace = c.req.query("workspace")?.trim();
    // Without this check the endpoint would load OpenCode config for arbitrary
    // directories (e.g. /etc), letting a client probe paths outside the roots
    // and potentially mounting MCP servers defined there.
    const workspace =
      rawWorkspace ? (resolveSessionWorkspace(rawWorkspace) ?? undefined) : undefined;    if (rawWorkspace && !workspace) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const servers = await opencodeEngine.listMcpServers(workspace);
    return c.json({ servers });
  });

  // ---------------------------------------------------------------------------
  // OpenCode Forms (question / permission prompts)
  // ---------------------------------------------------------------------------
  app.get(`${basePath}/sessions/:id/forms`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const forms = await opencodeEngine.listForms(session);
    return c.json({ forms });
  });

  app.post(`${basePath}/sessions/:id/forms/:formId/reply`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const parsed = FormReplyRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid answer", details: parsed.error.flatten() }, 400);
    }
    await opencodeEngine.replyForm(session, c.req.param("formId"), parsed.data.answer);
    return c.json({ replied: true });
  });

  app.post(`${basePath}/sessions/:id/forms/:formId/cancel`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const parsed = CancelFormRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    await opencodeEngine.cancelForm(session, c.req.param("formId"), parsed.data.message);
    return c.json({ cancelled: true });
  });

  // ---------------------------------------------------------------------------
  // Sessions & Mode Switching (Chat <-> Code)
  // ---------------------------------------------------------------------------
  app.post(`${basePath}/sessions`, async (c) => {
    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = CreateSessionRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const normalizedTier = modelRouter.normalizeTier(parsed.data.modelTier, parsed.data.mode);

    let workspacePath: string | null = null;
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
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 200) : 100;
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
        await deps.memoryEngine
          ?.syncThreadTitle(updated.mastraThreadId || sessionId, title)
          .catch(() => {});
      }
    }

    if (workspacePath !== undefined) {
      const resolvedPath = resolveSessionWorkspace(workspacePath);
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

  app.delete(`${basePath}/sessions/:id`, async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    const discardsPartial = !discardPartialOnStop.has(sessionId);
    discardPartialOnStop.add(sessionId);
    try {
      const { value: deleted } = await turns.runExclusive(sessionId, async () => {
        approvalGate.forgetSession(sessionId);
        const removed = await store.deleteSession(sessionId);
        if (openCodeEnabled && removed && session) {
          await opencodeEngine.removeRemoteSession(session);
        }
        if (removed && deps.memoryEngine) {
          const threadId = session?.mastraThreadId || sessionId;
          const existing = await deps.memoryEngine.memory
            .getThreadById({
              threadId,
              resourceId: deps.memoryEngine.resourceId,
            })
            .catch(() => null);
          if (existing) {
            await deps.memoryEngine.memory.deleteThread(threadId).catch(() => {});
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
      const resolved = resolveSessionWorkspace(parsed.data.workspacePath);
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
          error: "Cannot switch mode while a turn is in flight. Wait for it to finish or stop it first.",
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
          bridgedMemoryCount = syncResult.entriesSynced;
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
            error: "Cannot switch mode while a turn is in flight. Wait for it to finish or stop it first.",
            code: "SESSION_BUSY",
          },
          409,
        );
      }
      throw err;
    }
  });

  // ---------------------------------------------------------------------------
  // Unified Message Dispatch (Mastra vs OpenCode V2)
  // ---------------------------------------------------------------------------
  app.post(`${basePath}/sessions/:id/messages`, async (c) => {
    const sessionId = c.req.param("id");
    // Register admission synchronously before any await so a stop invoked after
    // this request arrived supersedes it deterministically.
    const admission = turns.beginMessageAdmission(sessionId);
    try {
      const session = await store.getSession(sessionId);
      if (!session) return c.json({ error: "Session not found" }, 404);

      const body = await readJsonBody(c);
      if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);

      const parsed = SendMessageRequestSchema.safeParse(body.data);
      if (!parsed.success) {
        return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
      }

      const { mode } = routeTurn(parsed.data);
      if (mode === "code" && !session.workspacePath) {
        return c.json({ error: "请先选择项目工作区，再发送编程任务。" }, 400);
      }
      if (parsed.data.content.length > MAX_MESSAGE_CONTENT_LENGTH) {
        return c.json(
          { error: `Message content exceeds maximum length of ${MAX_MESSAGE_CONTENT_LENGTH} characters` },
          400,
        );
      }

      let totalAttachmentBytes = 0;
      for (const attachment of parsed.data.attachments ?? []) {
        const mime = attachment.mime.trim();
        if (!SAFE_MIME_REGEX.test(mime)) {
          return c.json({ error: `Invalid attachment MIME type: ${attachment.mime}` }, 400);
        }
        if (mime.toLowerCase() === "image/svg+xml") {
          return c.json({ error: "SVG attachments are not permitted" }, 400);
        }
        if (attachment.data.length > MAX_ATTACHMENT_BASE64_LENGTH) {
          return c.json(
            { error: `Attachment "${attachment.name}" exceeds maximum allowed size` },
            400,
          );
        }
        totalAttachmentBytes += attachment.data.length;
        if (totalAttachmentBytes > MAX_TOTAL_ATTACHMENTS_BASE64_LENGTH) {
          return c.json({ error: "Total attachments size exceeds maximum allowed limit" }, 400);
        }
      }

      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      const assistantMessageId = crypto.randomUUID();
      const idempotencyKey =
        c.req.header("Idempotency-Key")?.trim() || parsed.data.clientRequestId?.trim() || undefined;
      // "Stop then immediately regenerate" should not surface SESSION_BUSY: give
      // an in-flight stop a moment to finish before rejecting the message.
      try {
        await turns.waitForStopToSettle(session.id);
      } catch {
        // Stop never settled; fall through so enqueueDurable's own check rejects it.
      }
      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }
      const enqueued = await turns.enqueueDurable(session, parsed.data, assistantMessageId, {
        clientRequestId: idempotencyKey,
        admission,
      });
      if (!enqueued.accepted) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      return c.json(
        {
          accepted: true,
          messageId: enqueued.messageId,
          mode,
          ...(enqueued.deduplicated ? { deduplicated: true } : {}),
        },
        202,
      );
    } finally {
      turns.endMessageAdmission(admission);
    }
  });

  app.post(`${basePath}/sessions/:id/abort`, async (c) => {
    try {
      // Strictly validate the optional conditional-cancel target. A malformed
      // body or an empty/invalid `messageId` must never silently downgrade to
      // an unconditional abort that could cancel a newer active turn.
      let rawBody: string;
      try {
        rawBody = await c.req.text();
      } catch {
        return c.json({ error: "Failed to read abort request body" }, 400);
      }
      let parsedBody: unknown;
      if (rawBody.trim().length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          return c.json({ error: "Invalid JSON body" }, 400);
        }
        if (
          parsedBody === null ||
          typeof parsedBody !== "object" ||
          Array.isArray(parsedBody)
        ) {
          return c.json({ error: "Invalid abort request body" }, 400);
        }
        const bodyRecord = parsedBody as Record<string, unknown>;
        const allowedKeys = new Set(["messageId", "expectedMessageId", "turnId"]);
        const unknownKeys = Object.keys(bodyRecord).filter((key) => !allowedKeys.has(key));
        if (unknownKeys.length > 0) {
          return c.json(
            { error: `Unknown abort field(s): ${unknownKeys.join(", ")}` },
            400,
          );
        }
      }

      const bodyRecord =
        parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
          ? (parsedBody as Record<string, unknown>)
          : {};
      const aliasValues: string[] = [];
      for (const key of ["messageId", "expectedMessageId", "turnId"] as const) {
        if (!Object.prototype.hasOwnProperty.call(bodyRecord, key)) continue;
        const value = bodyRecord[key];
        if (typeof value !== "string") {
          return c.json({ error: `${key} must be a non-empty string` }, 400);
        }
        const trimmed = value.trim();
        if (!trimmed) {
          return c.json({ error: `${key} must be a non-empty string` }, 400);
        }
        aliasValues.push(trimmed);
      }
      if (new Set(aliasValues).size > 1) {
        return c.json({ error: "Conflicting abort messageId fields" }, 400);
      }

      const queryValues = c.req.queries("messageId") ?? [];
      if (queryValues.length > 1) {
        return c.json({ error: "Duplicate messageId query parameter" }, 400);
      }
      let queryTarget: string | undefined;
      if (queryValues.length === 1) {
        const trimmed = queryValues[0]!.trim();
        if (!trimmed) {
          return c.json({ error: "messageId query must be a non-empty string" }, 400);
        }
        queryTarget = trimmed;
      }

      const bodyTarget = aliasValues[0];
      if (bodyTarget && queryTarget && bodyTarget !== queryTarget) {
        return c.json({ error: "Conflicting abort messageId fields" }, 400);
      }
      const targetMessageId = bodyTarget ?? queryTarget;

      const aborted = targetMessageId
        ? await turns.abort(c.req.param("id"), { messageId: targetMessageId })
        : await turns.abort(c.req.param("id"));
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

  app.post(`${basePath}/sessions/:id/truncate`, async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    const parsed = TruncateSessionRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid truncate request", details: parsed.error.flatten() }, 400);
    }
    const { deleteCount } = parsed.data;
    if (deleteCount === undefined) {
      return c.json({ error: "deleteCount is required" }, 400);
    }
    const restoreFiles = parsed.data.restoreFiles ?? config.OPENCODE_REVERT_FILES;

    const discardsPartial = !discardPartialOnStop.has(sessionId);
    discardPartialOnStop.add(sessionId);
    try {
      const { value } = await turns.runExclusive(sessionId, async () => {
        // Resolve the cut server-side so the client's partial view of the
        // history can never shift what gets deleted.
        const total = await store.countMessages(sessionId);
        const keepCount = Math.max(0, total - deleteCount);
        const removedCount = Math.max(0, total - keepCount);

        // Compute converged Mastra Memory + persistent OpenCode revert plan.
        const history = removedCount ? await store.listMessages(sessionId, total) : [];
        const syncPlan = planTranscriptTruncationSync({
          sessionMode: session.mode,
          opencodeSessionId: session.opencodeSessionId,
          history,
          keepCount,
        });
        if (syncPlan.shouldRevertOpenCode && !openCodeEnabled) {
          throw new TranscriptSyncError("opencode", "OpenCode disabled. Re-enable it to revert native history.");
        }
        const revert = () =>
          opencodeEngine.revertRemoteToUserTurnCount(
            { ...session, mode: "code" },
            syncPlan.openCodeKeepUserTurns,
            restoreFiles,
          );
        const remoteRevert = syncPlan.shouldRevertOpenCode
          ? restoreFiles
            ? await withProjectWrite(projectRoot(config, session), c.req.raw.signal, revert)
            : await revert()
          : { reverted: false };
        if (remoteRevert.error) {
          throw new TranscriptSyncError("opencode", remoteRevert.error);
        }

        // Keep the primary Matrix transcript intact unless the engine's
        // authoritative history has also been truncated successfully.
        if (memoryEngine && syncPlan.shouldSyncMastra) {
          try {
            await memoryEngine.truncateThreadMessages(
              session.mastraThreadId || sessionId,
              syncPlan.mastraKeepCount,
            );
          } catch (err) {
            throw new TranscriptSyncError(
              "mastra",
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        const deletedCount = await store.truncateMessages(sessionId, keepCount);
        const remainingCount = await store.countMessages(sessionId);
        return { deletedCount, remainingCount, remoteRevert };
      });
      return c.json(value);
    } catch (err) {
      if (err instanceof TranscriptSyncError) {
        return c.json(
          {
            error: "Transcript synchronization failed; no Matrix messages were deleted.",
            code: "TRANSCRIPT_SYNC_FAILED",
            engine: err.engine,
            details: err.message,
          },
          502,
        );
      }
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
  app.get(`${basePath}/approvals/pending`, async (c) => {
    const approvals = await store.listPendingApprovals();
    return c.json({ approvals });
  });

  app.post(`${basePath}/approvals/:id/decision`, async (c) => {
    const approvalId = c.req.param("id");
    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = ApprovalDecisionRequestSchema.safeParse(body.data);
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
    c.header("X-Matrix-Server-Instance", bus.getInstanceId());

    return streamSSE(c, async (stream) => {
      let cleanedUp = false;
      let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
      let resolveStream: (() => void) | undefined;
      let unsubscribe: (() => void) | undefined;

      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        if (heartbeatTimer !== undefined) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = undefined;
        }
        unsubscribe?.();
        resolveStream?.();
      };

      const closed = new Promise<void>((resolve) => {
        resolveStream = resolve;
      });

      stream.onAbort(cleanup);

      const subscription = bus.subscribeWithReplay(
        sessionId,
        (event) => {
          if (cleanedUp) return;
          void stream
            .writeSSE({
              id: event.eventId,
              event: event.type,
              data: JSON.stringify(event),
            })
            .catch(cleanup);
        },
        lastEventId,
      );
      unsubscribe = subscription.unsubscribe;

      const sendHeartbeat = (initial = false) => {
        const eventId = bus.nextEventId();
        const payload: {
          activeConnections: number;
          serverInstanceId: string;
          resyncRequired?: boolean;
          resyncReason?: "server_restarted" | "replay_window_expired";
        } = {
          activeConnections: bus.activeConnectionCount(),
          serverInstanceId: bus.getInstanceId(),
        };
        if (initial && subscription.resyncRequired) {
          payload.resyncRequired = true;
          if (subscription.resyncReason) {
            payload.resyncReason = subscription.resyncReason;
          }
        }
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
            payload,
          }),
        });
      };

      // Flush the initial SSE frame immediately so HTTP clients resolve headers
      // without waiting for the first heartbeat interval.
      try {
        await sendHeartbeat(true);
      } catch {
        cleanup();
        return;
      }

      if (cleanedUp) return;

      heartbeatTimer = setInterval(() => {
        if (cleanedUp) return;
        void sendHeartbeat(false).catch(cleanup);
      }, 20_000);

      // Keep the stream open until the client disconnects.
      await closed;
    });
  };

  app.get(`${basePath}/events`, (c) => handleSSE(c, null));
  app.get(`${basePath}/sessions/:id/events`, (c) => handleSSE(c, c.req.param("id")));
}

class TranscriptSyncError extends Error {
  constructor(
    readonly engine: "mastra" | "opencode",
    message: string,
  ) {
    super(message);
    this.name = "TranscriptSyncError";
  }
}
