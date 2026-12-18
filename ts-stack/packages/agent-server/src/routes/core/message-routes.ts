import type { CoreConfig, MatrixPostgresStore } from "@matrix-agent/core-infra";
import { SendMessageRequestSchema, TruncateSessionRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { MatrixMemoryEngine } from "../../mastra/memory/mastra-memory.ts";
import { resolveMastraThreadId } from "../../mastra/memory/memory-thread.ts";
import { projectRoot, withProjectWrite } from "../../mastra/workspace/coding-policy.ts";
import type { OpenCodeV2Engine } from "../../opencode/execution/engine.ts";
import type { MemoryBridge } from "../../opencode/session/memory-bridge.ts";
import { planTranscriptTruncationSync } from "../../opencode/session/sync.ts";
import { routeTurn } from "../../turns/intent.ts";
import {
  IdempotencyConflictError,
  SessionBusyError,
  type SessionTurnQueue,
} from "../../turns/turn-queue.ts";
import {
  MAX_MESSAGE_CONTENT_LENGTH,
  readJsonBody,
  validateAttachments,
} from "../request-validation.ts";

export interface MessageRoutesDeps {
  config: CoreConfig;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  memoryBridge?: MemoryBridge;
  bus: SSEEventBus;
  opencodeEngine: OpenCodeV2Engine;
  turns: SessionTurnQueue;
  discardPartialOnStop: Set<string>;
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

/** Unified message dispatch, abort, and transcript truncation endpoints. */
export function registerMessageRoutes(app: Hono, basePath: string, deps: MessageRoutesDeps): void {
  const { config, store, memoryEngine, memoryBridge, opencodeEngine, turns, discardPartialOnStop } =
    deps;
  const openCodeEnabled = config.OPENCODE_ENABLED !== false;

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
          {
            error: `Message content exceeds maximum length of ${MAX_MESSAGE_CONTENT_LENGTH} characters`,
          },
          400,
        );
      }

      const attachmentError = validateAttachments(parsed.data.attachments);
      if (attachmentError) {
        return c.json({ error: attachmentError }, 400);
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
      let enqueued: Awaited<ReturnType<typeof turns.enqueueDurable>>;
      try {
        enqueued = await turns.enqueueDurable(session, parsed.data, assistantMessageId, {
          clientRequestId: idempotencyKey,
          admission,
        });
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return c.json({ error: err.message, code: "IDEMPOTENCY_CONFLICT" }, 409);
        }
        throw err;
      }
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
        if (parsedBody === null || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
          return c.json({ error: "Invalid abort request body" }, 400);
        }
        const bodyRecord = parsedBody as Record<string, unknown>;
        const allowedKeys = new Set(["messageId", "expectedMessageId", "turnId"]);
        const unknownKeys = Object.keys(bodyRecord).filter((key) => !allowedKeys.has(key));
        if (unknownKeys.length > 0) {
          return c.json({ error: `Unknown abort field(s): ${unknownKeys.join(", ")}` }, 400);
        }
      }

      const bodyRecord =
        parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)
          ? (parsedBody as Record<string, unknown>)
          : {};
      const aliasValues: string[] = [];
      for (const key of ["messageId", "expectedMessageId", "turnId"] as const) {
        if (!Object.hasOwn(bodyRecord, key)) continue;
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
        const removedMessages = removedCount ? history.slice(keepCount) : [];
        const syncPlan = planTranscriptTruncationSync({
          sessionMode: session.mode,
          opencodeSessionId: session.opencodeSessionId,
          history,
          keepCount,
        });
        if (syncPlan.shouldRevertOpenCode && !openCodeEnabled) {
          throw new TranscriptSyncError(
            "opencode",
            "OpenCode disabled. Re-enable it to revert native history.",
          );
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
              resolveMastraThreadId(session),
              syncPlan.mastraKeepCount,
            );
          } catch (err) {
            throw new TranscriptSyncError(
              "mastra",
              err instanceof Error ? err.message : String(err),
            );
          }
        }

        // Native OpenCode turns live outside Mastra's conversation history, but
        // their bridged context notes still sit in the Mastra thread. Remove
        // exactly the notes sourced from deleted messages before touching the
        // Matrix transcript so memory cleanup stays consistent with the rewind.
        if (memoryEngine && memoryBridge) {
          try {
            await memoryBridge.removeBridgedOpenCodeMemories(sessionId, removedMessages);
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
}
