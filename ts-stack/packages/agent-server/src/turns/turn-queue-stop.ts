import type { TurnQueueState } from "./turn-queue-state.ts";
import { type AbortOptions, SessionBusyError } from "./turn-queue-types.ts";

/** Stops the active turn (if any) and drops all queued follow-ups. */
export async function abortSession(
  state: TurnQueueState,
  sessionId: string,
  target?: string | AbortOptions,
): Promise<boolean> {
  // Validate strict-messageId targets before touching the queue. An empty,
  // whitespace-only, or non-string target is invalid and must reject instead
  // of degrading to an unconditional stop of the whole session.
  const rawMessageId =
    typeof target === "string"
      ? target
      : target && typeof target === "object" && "messageId" in target
        ? (target as { messageId?: unknown }).messageId
        : undefined;
  if (rawMessageId !== undefined) {
    if (typeof rawMessageId !== "string" || rawMessageId.trim().length === 0) {
      throw new Error("abort messageId must be a non-empty string");
    }
    return cancelSessionTurn(state, sessionId, rawMessageId.trim());
  }
  const { aborted } = await runExclusiveSession(state, sessionId, async () => undefined);
  return aborted;
}

/**
 * Conditional cancellation of one specific turn. It only affects the turn
 * matching `messageId`, so a stale/late stop request can never cancel a newer
 * active or queued task.
 */
export async function cancelSessionTurn(
  state: TurnQueueState,
  sessionId: string,
  messageId: string,
): Promise<boolean> {
  await state.waitForStopToSettle(sessionId);

  const deadline = state.createStopDeadline();
  const queue = state.queued.get(sessionId);
  const queuedIndex = queue?.findIndex((turn) => turn.assistantMessageId === messageId) ?? -1;
  if (queue && queuedIndex >= 0) {
    const turn = queue[queuedIndex]!;
    const wasEffective = turn.ready && !turn.dropped && !turn.abortController.signal.aborted;
    turn.dropped = true;
    turn.abortController.abort();
    turn.resolveQueuedEvent?.(false);
    queue.splice(queuedIndex, 1);
    if (queue.length === 0) state.queued.delete(sessionId);
    let cancelError: unknown;
    try {
      if (turn.prepared) {
        await state.withStopTimeout(
          Promise.allSettled([turn.prepared.catch(() => {})]),
          deadline,
          `Stop timed out waiting for persistence of turn ${messageId}`,
        );
      }
      if (turn.cancelError) throw turn.cancelError;
      const ids = turn.persistedMessageId ? [turn.persistedMessageId] : [];
      await state.withStopTimeout(
        state.cancelPersistedTurns(sessionId, ids),
        deadline,
        `Stop timed out cancelling queued turn ${messageId}`,
      );
    } catch (err) {
      cancelError = err;
    } finally {
      if (wasEffective) {
        state.enqueueQueueEvent(sessionId, () => {
          const remaining = state.effectiveQueuedTurns(sessionId).length;
          state.deps.onQueueCleared?.(sessionId, 1, {
            messageId,
            remaining,
          });
        });
      }
    }
    if (cancelError) throw cancelError;
    return true;
  }

  const active = state.active.get(sessionId);
  if (!active || active.messageId !== messageId) return false;
  if (state.stopping.has(sessionId)) throw new SessionBusyError(sessionId);
  state.stopping.add(sessionId);
  let activeError: unknown;
  let stopFailure: unknown;
  try {
    active.abortController.abort();
    const settled = await state.waitForActiveSettlement(active, deadline);
    state.recordPreStartTimeout(active, settled);
    // A first message can be active while its durable insert is still in
    // flight. Wait for that preparation so a persistence cancellation
    // failure is surfaced to the stop instead of silently succeeding, but
    // never wait forever on a blocked database write.
    if (active.turn.prepared) {
      try {
        await state.withStopTimeout(
          active.turn.prepared.catch(() => {}),
          deadline,
          `Stop timed out waiting for persistence of turn ${active.messageId}`,
        );
      } catch (err) {
        if (!active.turn.executionStarted) active.turn.cancelError ??= err;
      }
    }
    if (state.active.get(sessionId)?.abortController === active.abortController) {
      state.active.delete(sessionId);
    }
    activeError = active.turn.cancelError ?? active.turn.finalStateError;
  } catch (err) {
    stopFailure = err;
  } finally {
    let idleFailure: unknown;
    try {
      await state.runSessionIdleWithTimeout(sessionId, active.messageId, deadline);
    } catch (err) {
      idleFailure = err;
    } finally {
      state.stopping.delete(sessionId);
      state.startNext(sessionId);
    }
    if (stopFailure === undefined) stopFailure = idleFailure;
  }
  if (stopFailure) throw stopFailure;
  if (activeError) throw activeError;
  return true;
}

/**
 * Serializes a destructive session operation with engine turns:
 * stop + drop queue -> block new enqueues -> run `fn` -> unblock.
 */
export async function runExclusiveSession<T>(
  state: TurnQueueState,
  sessionId: string,
  fn: (aborted: boolean) => Promise<T>,
): Promise<{ aborted: boolean; value: T }> {
  // Synchronously supersede send requests that arrived before this stop.
  // Sends that arrive afterwards are admitted only after the stop settles.
  state.cancelAdmissions(sessionId);
  state.stopSequence += 1;
  state.lastSessionStopSeq.set(sessionId, state.stopSequence);
  const recoveryAtStop = state.recoveryBarrier;
  // A user that just pressed "stop" often immediately presses "regenerate":
  // wait for the in-flight stop to finish instead of failing with 409.
  await state.waitForStopToSettle(sessionId);
  // Two callers can wake up from the wait together; the first one to grab
  // the lock wins and the loser fails fast (it will succeed on retry).
  if (state.stopping.has(sessionId)) throw new SessionBusyError(sessionId);
  state.stopping.add(sessionId);
  // Every bounded wait on this stop path (active settlement, queued
  // persistence/cancellation, crash recovery, idle cleanup) shares one
  // deadline, so a multi-stage stop cannot consume the full grace budget
  // repeatedly.
  const deadline = state.createStopDeadline();

  const activeMessageId = state.active.get(sessionId)?.messageId;
  let stopFailure: unknown;
  let result: { aborted: boolean; value: T } | undefined;
  try {
    const aborted = await state.stopActive(sessionId, deadline);
    const value = await fn(aborted);
    // If startup recovery was still running, wait until it observes this stop
    // and durably cancels any pending queued rows for the session before we
    // report the stop as complete. A blocked recovery DB write must not hold
    // the stop lock forever.
    if (recoveryAtStop) {
      await state.withStopTimeout(
        recoveryAtStop.catch(() => {}),
        deadline,
        `Stop timed out waiting for crash recovery of session ${sessionId}`,
      );
    }
    const recoveryCancelled = state.recoveryStoppedSessions.get(sessionId) ?? 0;
    state.recoveryStoppedSessions.delete(sessionId);
    const recoveryError = state.recoveryStopErrors.get(sessionId);
    state.recoveryStopErrors.delete(sessionId);
    if (recoveryError) throw recoveryError;
    result = { aborted: aborted || recoveryCancelled > 0, value };
  } catch (err) {
    stopFailure = err;
  } finally {
    // `fn` may need the live snapshot (e.g. to persist partial output), so
    // only release it after maintenance has finished. Always unblock the
    // session even if the idle hook fails or its database write hangs.
    let idleFailure: unknown;
    try {
      await state.runSessionIdleWithTimeout(sessionId, activeMessageId, deadline);
    } catch (err) {
      idleFailure = err;
    } finally {
      state.stopping.delete(sessionId);
    }
    // Preserve the primary stop failure instead of masking it with a
    // secondary idle-cleanup timeout after the shared budget is exhausted.
    if (stopFailure === undefined) stopFailure = idleFailure;
  }
  if (stopFailure) throw stopFailure;
  return result!;
}
