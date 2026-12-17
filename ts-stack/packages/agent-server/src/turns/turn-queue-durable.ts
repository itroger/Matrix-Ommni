import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { TurnQueueState } from "./turn-queue-state.ts";
import {
  type EnqueueDurableResult,
  type MessageAdmission,
  type PreparedTurn,
  pendingEnqueuedAtMs,
} from "./turn-queue-types.ts";

/**
 * Durably accepts a message:
 * 1. Deduplicates retries via `clientRequestId` (in-flight + PostgreSQL).
 * 2. Persists the user message with `turnState = "queued"` BEFORE returning
 *    `accepted: true`, so accepted turns survive server crashes/restarts.
 * 3. Rolls back the persisted queued row if a concurrent stop raced in.
 */
export async function enqueueDurableTurn(
  state: TurnQueueState,
  session: Session,
  input: SendMessageRequest,
  assistantMessageId: string,
  options?: { clientRequestId?: string; admission?: MessageAdmission },
): Promise<EnqueueDurableResult> {
  const clientRequestId = options?.clientRequestId?.trim() || input.clientRequestId?.trim();
  const dedupKey = clientRequestId ? `${session.id}:${clientRequestId}` : null;
  const admission = options?.admission;

  if (dedupKey) {
    const inflight = state.inflightRequests.get(dedupKey);
    if (inflight) {
      const res = await inflight;
      return { ...res, deduplicated: true };
    }
  }

  if (admission?.cancelled || state.stopping.has(session.id)) {
    return { accepted: false, messageId: assistantMessageId };
  }

  // Requests arriving while a restart is still restoring previously accepted
  // queued turns must wait, so recovered turns keep their place at the front.
  if (state.recoveryBarrier) {
    const stopSeqAtWait = state.lastSessionStopSeq.get(session.id) ?? 0;
    await state.recoveryBarrier;
    if (
      admission?.cancelled ||
      state.stopping.has(session.id) ||
      (state.lastSessionStopSeq.get(session.id) ?? 0) !== stopSeqAtWait
    ) {
      return { accepted: false, messageId: assistantMessageId };
    }
    // Concurrent retries that all waited on the recovery barrier must
    // re-check the in-flight map; otherwise both would write a duplicate row.
    if (dedupKey) {
      const inflightAfterRecovery = state.inflightRequests.get(dedupKey);
      if (inflightAfterRecovery) {
        const res = await inflightAfterRecovery;
        return { ...res, deduplicated: true };
      }
    }
  }

  const enqueuedAtMs = state.nextEnqueuedAtMs();

  // Reserve the FIFO slot synchronously before awaiting persistence. When
  // several prompts arrive concurrently, their queue order is their arrival
  // order even if the PostgreSQL inserts finish out of order. The turn's
  // runner awaits `prepared` before touching the row or starting the engine.
  let settlePrepared!: (value: PreparedTurn) => void;
  const prepared = new Promise<PreparedTurn>((resolve) => {
    settlePrepared = resolve;
  });
  const turn = state.pushToQueue(session.id, input, assistantMessageId, {
    prepared,
    enqueuedAtMs,
    ready: false,
    // Do not broadcast a queued bubble until durable persistence succeeds;
    // otherwise a failed insert leaves clients with a ghost optimistic entry.
    deferQueuedEvent: true,
  });

  const deps = state.deps;
  const work = (async (): Promise<EnqueueDurableResult> => {
    try {
      if (clientRequestId && deps.findByClientRequestId) {
        const existing = await deps.findByClientRequestId(session.id, clientRequestId);
        if (existing) {
          turn.dropped = true;
          state.removeQueuedTurn(session.id, turn);
          settlePrepared({ run: false });
          return {
            accepted: true,
            deduplicated: true,
            messageId: existing.turnId,
          };
        }
      }

      let persistedMessageId: string | undefined;
      if (deps.persistQueuedMessage) {
        try {
          const persisted = await deps.persistQueuedMessage(
            session,
            input,
            assistantMessageId,
            clientRequestId,
            { enqueuedAt: new Date(enqueuedAtMs).toISOString() },
          );
          persistedMessageId = persisted.id;
        } catch (persistError) {
          // Another process/request may have won a DB-level idempotency
          // unique constraint race; resolve to the existing accepted row.
          if (clientRequestId && deps.findByClientRequestId) {
            const existing = await deps
              .findByClientRequestId(session.id, clientRequestId)
              .catch(() => null);
            if (existing) {
              turn.dropped = true;
              state.removeQueuedTurn(session.id, turn);
              settlePrepared({ run: false });
              return {
                accepted: true,
                deduplicated: true,
                messageId: existing.turnId,
              };
            }
          }
          throw persistError;
        }
      }

      // Re-check after awaiting DB persistence: if a stop/delete/abort raced
      // in, remove the unstarted queued row and reject cleanly.
      if (
        admission?.cancelled ||
        turn.dropped ||
        turn.abortController.signal.aborted ||
        state.stopping.has(session.id)
      ) {
        turn.dropped = true;
        state.removeQueuedTurn(session.id, turn);
        if (persistedMessageId) {
          try {
            await state.cancelPersistedTurns(session.id, [persistedMessageId]);
          } catch (cancelError) {
            turn.cancelError = cancelError;
            throw cancelError;
          }
        }
        settlePrepared({ run: false });
        return { accepted: false, messageId: assistantMessageId };
      }

      turn.persistedMessageId = persistedMessageId;
      turn.ready = true;
      // Emit through the per-session chain so concurrent inserts that finish
      // out of order still broadcast turn.queued in arrival FIFO order.
      turn.resolveQueuedEvent?.(true);
      settlePrepared({ run: true, persistedMessageId });
      return { accepted: true, messageId: assistantMessageId };
    } catch (err) {
      turn.dropped = true;
      state.removeQueuedTurn(session.id, turn);
      settlePrepared({ run: false });
      throw err;
    }
  })();

  if (dedupKey) {
    state.inflightRequests.set(dedupKey, work);
    try {
      return await work;
    } finally {
      if (state.inflightRequests.get(dedupKey) === work) {
        state.inflightRequests.delete(dedupKey);
      }
    }
  }

  return work;
}

/**
 * Startup crash recovery for durable turns:
 * - Turns that were `running` when the server exited are marked `interrupted`
 *   and given an explicit recoverable assistant marker. They are NEVER
 *   blindly re-executed because they may have already performed tool calls
 *   with external side effects.
 * - Turns that were `queued` (accepted & persisted, never started) are
 *   re-enqueued in original FIFO order so no accepted prompt is lost.
 */
export async function recoverPendingTurns(
  state: TurnQueueState,
): Promise<{ recoveredQueued: number; markedInterrupted: number }> {
  const task = recoverPendingTurnsInternal(state);
  // Swallow rejection only for waiters: callers of recoverPendingTurns still
  // receive the original error from `task`.
  const barrier = task.then(
    () => undefined,
    () => undefined,
  );
  state.recoveryBarrier = barrier;
  try {
    return await task;
  } finally {
    if (state.recoveryBarrier === barrier) state.recoveryBarrier = null;
  }
}

async function recoverPendingTurnsInternal(
  state: TurnQueueState,
): Promise<{ recoveredQueued: number; markedInterrupted: number }> {
  const deps = state.deps;
  if (!deps.listPendingTurnMessages) {
    return { recoveredQueued: 0, markedInterrupted: 0 };
  }

  const recoveryStartStopSeq = state.stopSequence;
  const pending = [...(await deps.listPendingTurnMessages())].sort((a, b) => {
    return pendingEnqueuedAtMs(a) - pendingEnqueuedAtMs(b);
  });
  let recoveredQueued = 0;
  let markedInterrupted = 0;

  for (const msg of pending) {
    const meta = (msg.metadata ?? {}) as Record<string, unknown>;
    const turnState = meta.turnState;
    const turnId =
      typeof meta.turnId === "string" && meta.turnId.length > 0 ? meta.turnId : crypto.randomUUID();

    if (turnState === "running") {
      await deps.markTurnState?.(msg.id, "interrupted", {
        interruptedReason: "server_restart",
        interruptedAt: new Date().toISOString(),
      });
      await deps.recordInterruptedTurn?.(msg.sessionId, msg, turnId);
      markedInterrupted += 1;
      continue;
    }

    if (turnState === "queued") {
      // A stop/abort/delete issued after recovery started supersedes any
      // queued rows not yet restored. Cancel them durably instead of
      // re-enqueueing them after the stop finishes.
      if ((state.lastSessionStopSeq.get(msg.sessionId) ?? 0) > recoveryStartStopSeq) {
        try {
          await state.cancelPersistedTurns(msg.sessionId, [msg.id]);
          state.recoveryStoppedSessions.set(
            msg.sessionId,
            (state.recoveryStoppedSessions.get(msg.sessionId) ?? 0) + 1,
          );
        } catch (cancelError) {
          state.recoveryStopErrors.set(msg.sessionId, cancelError);
        }
        continue;
      }

      const recoveredInput: SendMessageRequest = {
        content: msg.content,
        platform: msg.platform ?? "web",
        ...(meta.turnMode === "chat" || meta.turnMode === "code" || meta.turnMode === "image"
          ? { turnMode: meta.turnMode }
          : {}),
        ...(meta.modelTier === "local" || meta.modelTier === "cloud-fast"
          ? { modelTier: meta.modelTier }
          : {}),
        ...(typeof meta.localModelId === "string" ? { localModelId: meta.localModelId } : {}),
        ...(typeof meta.cloudModelId === "string" ? { cloudModelId: meta.cloudModelId } : {}),
        ...(meta.context && typeof meta.context === "object"
          ? { context: meta.context as SendMessageRequest["context"] }
          : {}),
        ...(Array.isArray(meta.attachments)
          ? { attachments: meta.attachments as SendMessageRequest["attachments"] }
          : {}),
        ...(typeof meta.clientRequestId === "string"
          ? { clientRequestId: meta.clientRequestId }
          : {}),
      };

      const enqueuedAtMs = pendingEnqueuedAtMs(msg);
      state.lastEnqueuedAtMs = Math.max(state.lastEnqueuedAtMs, enqueuedAtMs);
      state.pushToQueue(msg.sessionId, recoveredInput, turnId, {
        persistedMessageId: msg.id,
        enqueuedAtMs,
      });
      recoveredQueued += 1;
    }
  }

  return { recoveredQueued, markedInterrupted };
}
