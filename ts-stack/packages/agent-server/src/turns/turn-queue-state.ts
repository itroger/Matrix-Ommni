import type { Session } from "@matrix-agent/shared-types";
import type { TurnIntent } from "./intent.ts";
import {
  type ActiveTurn,
  type DurableTurnState,
  type EnqueueDurableResult,
  type MessageAdmission,
  type PreparedTurn,
  type PushTurnOptions,
  type QueuedTurn,
  SessionBusyError,
  type SessionTurnQueueOptions,
  type StopDeadline,
  type TurnQueueDeps,
} from "./turn-queue-types.ts";

/**
 * Internal state + primitive operations for `SessionTurnQueue`.
 *
 * Split out of the public facade so durable admission/recovery and stop
 * orchestration can live in focused modules without duplicating queue state.
 * Not exported from the public `turn-queue.ts` surface.
 */
export class TurnQueueState {
  readonly active = new Map<string, ActiveTurn>();
  readonly queued = new Map<string, QueuedTurn[]>();
  readonly stopping = new Set<string>();
  /** In-flight idempotency entries keyed by `${sessionId}:${clientRequestId}`. */
  readonly inflightRequests = new Map<
    string,
    { promise: Promise<EnqueueDurableResult>; intent: TurnIntent }
  >();
  /** Send requests that have entered the HTTP layer but not finished enqueueing. */
  readonly admissions = new Map<string, Set<MessageAdmission>>();
  readonly stopSettleTimeoutMs: number;
  readonly stopSettlePollMs: number;
  readonly abortGraceMs: number;
  /** Monotonic acceptance timestamp; preserves arrival FIFO across concurrent DB writes. */
  lastEnqueuedAtMs = 0;
  /** Blocks new durable enqueues until startup crash recovery has restored old turns. */
  recoveryBarrier: Promise<void> | null = null;
  /** Global stop counter + per-session last stop, used to cancel recovery/enqueue races. */
  stopSequence = 0;
  readonly lastSessionStopSeq = new Map<string, number>();
  /** Serializes deferred `onTurnQueued` broadcasts in arrival order per session. */
  readonly queuedEventChains = new Map<string, Promise<void>>();
  /** Tracks crash-recovery rows cancelled by a concurrent stop, per session. */
  readonly recoveryStoppedSessions = new Map<string, number>();
  /** Persistence cancellation failures encountered during recovery, per session. */
  readonly recoveryStopErrors = new Map<string, unknown>();

  constructor(
    readonly deps: TurnQueueDeps,
    options?: SessionTurnQueueOptions,
  ) {
    this.stopSettleTimeoutMs = options?.stopSettleTimeoutMs ?? 10_000;
    this.stopSettlePollMs = options?.stopSettlePollMs ?? 25;
    this.abortGraceMs = options?.abortGraceMs ?? 8_000;
  }

  isStopping(sessionId: string): boolean {
    return this.stopping.has(sessionId);
  }

  /** Strictly increasing wall-clock ms so same-ms prompts keep arrival order. */
  nextEnqueuedAtMs(): number {
    const now = Date.now();
    this.lastEnqueuedAtMs = Math.max(now, this.lastEnqueuedAtMs + 1);
    return this.lastEnqueuedAtMs;
  }

  /** Registers a send request synchronously at route entry. */
  beginMessageAdmission(sessionId: string): MessageAdmission {
    const admission: MessageAdmission = { sessionId, cancelled: false };
    let set = this.admissions.get(sessionId);
    if (!set) {
      set = new Set();
      this.admissions.set(sessionId, set);
    }
    set.add(admission);
    return admission;
  }

  /** Releases a send admission once the request has been accepted/rejected. */
  endMessageAdmission(admission: MessageAdmission): void {
    const set = this.admissions.get(admission.sessionId);
    if (!set) return;
    set.delete(admission);
    if (set.size === 0) this.admissions.delete(admission.sessionId);
  }

  cancelAdmissions(sessionId: string): void {
    const set = this.admissions.get(sessionId);
    if (!set) return;
    for (const admission of set) admission.cancelled = true;
  }

  /**
   * Waits until a concurrent stop (abort/delete/truncate) has finished. Raises
   * `SessionBusyError` only when the stop genuinely never settles, so callers
   * can still surface a 409 for stuck sessions instead of hanging forever.
   */
  async waitForStopToSettle(sessionId: string): Promise<void> {
    const deadline = Date.now() + this.stopSettleTimeoutMs;
    while (this.stopping.has(sessionId)) {
      if (Date.now() >= deadline) throw new SessionBusyError(sessionId);
      await new Promise((resolve) => setTimeout(resolve, this.stopSettlePollMs));
    }
  }

  /** Accepted, persisted, executable queued turns (excludes preparing/dropped). */
  effectiveQueuedTurns(sessionId: string): QueuedTurn[] {
    return (this.queued.get(sessionId) ?? []).filter(
      (turn) => turn.ready && !turn.dropped && !turn.abortController.signal.aborted,
    );
  }

  hasPendingTurns(sessionId: string): boolean {
    return this.active.has(sessionId) || this.effectiveQueuedTurns(sessionId).length > 0;
  }

  /** Active turn plus effective queued follow-ups for observability/debugging. */
  pendingCount(sessionId: string): number {
    return (this.active.has(sessionId) ? 1 : 0) + this.effectiveQueuedTurns(sessionId).length;
  }

  removeQueuedTurn(sessionId: string, turn: QueuedTurn): void {
    turn.resolveQueuedEvent?.(false);
    // Removing a queued turn must also release any in-flight pre-accept wait
    // (e.g. user approval) bound to this turn's cancellation signal.
    turn.abortController.abort();
    const queue = this.queued.get(sessionId);
    if (!queue) return;
    const index = queue.indexOf(turn);
    if (index === -1) return;
    queue.splice(index, 1);
    if (queue.length === 0) this.queued.delete(sessionId);
  }

  announceQueuedTurn(sessionId: string, turn: QueuedTurn): void {
    const effective = this.effectiveQueuedTurns(sessionId);
    const index = effective.indexOf(turn);
    this.deps.onTurnQueued?.(sessionId, {
      messageId: turn.assistantMessageId,
      content: turn.intent.content,
      platform: turn.intent.platform,
      position: index >= 0 ? index + 1 : (turn.queuedPosition ?? 1),
    });
  }

  /**
   * Broadcast a queue lifecycle event in arrival order relative to deferred
   * `turn.queued` events. When no queued event is pending it fires immediately
   * so a targeted cancellation is observable as soon as the stop settles.
   */
  enqueueQueueEvent(sessionId: string, emit: () => void): void {
    const previous = this.queuedEventChains.get(sessionId);
    if (!previous) {
      emit();
      return;
    }
    let chain!: Promise<void>;
    chain = previous
      .then(() => {
        emit();
      })
      .catch(() => {})
      .finally(() => {
        if (this.queuedEventChains.get(sessionId) === chain) {
          this.queuedEventChains.delete(sessionId);
        }
      });
    this.queuedEventChains.set(sessionId, chain);
  }

  pushToQueue(
    sessionId: string,
    intent: TurnIntent,
    assistantMessageId: string,
    options?: PushTurnOptions,
  ): QueuedTurn {
    const queue = this.queued.get(sessionId) ?? [];
    const wasQueued = this.active.has(sessionId) || queue.length > 0;
    const turn: QueuedTurn = {
      sessionId,
      intent,
      assistantMessageId,
      persistedMessageId: options?.persistedMessageId,
      prepared: options?.prepared,
      executionStarted: false,
      abortController: new AbortController(),
      enqueuedAtMs: options?.enqueuedAtMs ?? this.nextEnqueuedAtMs(),
      wasQueued,
      ready: options?.ready ?? true,
    };
    queue.push(turn);
    this.queued.set(sessionId, queue);
    if (wasQueued) {
      turn.queuedPosition = queue.length;
      const shouldChain =
        Boolean(options?.deferQueuedEvent) || this.queuedEventChains.has(sessionId);
      if (shouldChain) {
        let resolveEvent!: (emit: boolean) => void;
        const eventReady = new Promise<boolean>((resolve) => {
          resolveEvent = resolve;
        });
        turn.resolveQueuedEvent = resolveEvent;
        const previous = this.queuedEventChains.get(sessionId) ?? Promise.resolve();
        let chain!: Promise<void>;
        chain = previous
          .then(async () => {
            const emit = await eventReady;
            if (!emit || turn.dropped) return;
            this.announceQueuedTurn(sessionId, turn);
          })
          .catch(() => {})
          .finally(() => {
            if (this.queuedEventChains.get(sessionId) === chain) {
              this.queuedEventChains.delete(sessionId);
            }
          });
        this.queuedEventChains.set(sessionId, chain);
        if (!options?.deferQueuedEvent) resolveEvent(true);
      } else {
        this.announceQueuedTurn(sessionId, turn);
      }
    }
    this.startNext(sessionId);
    return turn;
  }

  /**
   * Cancels persisted queued rows. Prefer deletion, fall back to marking them
   * `cancelled` so a stop never silently leaves resurrectable queued rows.
   */
  async cancelPersistedTurns(sessionId: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    let dropError: unknown;
    if (this.deps.dropQueuedMessages) {
      try {
        await this.deps.dropQueuedMessages(sessionId, messageIds);
        return;
      } catch (err) {
        dropError = err;
      }
    }
    if (this.deps.markTurnState) {
      try {
        const cancelledAt = new Date().toISOString();
        for (const messageId of messageIds) {
          await this.deps.markTurnState(messageId, "cancelled", { cancelledAt });
        }
        return;
      } catch (markError) {
        throw dropError ?? markError;
      }
    }
    if (dropError) throw dropError;
  }

  async reportTurnError(sessionId: string, err: unknown): Promise<void> {
    try {
      await this.deps.onTurnError(sessionId, err);
    } catch {
      // Never let error reporting break queue cleanup.
    }
  }

  async markPersistedTurnFinalState(
    turn: QueuedTurn,
    state: DurableTurnState,
    extraMetadata?: Record<string, unknown>,
  ): Promise<void> {
    if (!turn.persistedMessageId || !this.deps.markTurnState) return;
    try {
      await this.deps.markTurnState(turn.persistedMessageId, state, extraMetadata);
    } catch (err) {
      if (state === "cancelled") turn.finalStateError = err;
      await this.reportTurnError(turn.sessionId, err);
    }
  }

  /**
   * Single wall-clock deadline shared by every bounded await in one stop
   * operation. A multi-stage stop (active settlement -> persistence/cancel ->
   * recovery -> idle cleanup) spends from this one budget instead of granting
   * each stage a fresh full timeout.
   */
  createStopDeadline(): StopDeadline {
    return { expiresAtMs: Date.now() + this.abortGraceMs };
  }

  /**
   * Bounds a stop-path await (database write, persistence preparation, idle
   * cleanup) so a permanently blocked database call cannot keep the session
   * in `stopping` forever. Uses the shared stop deadline so sequential stages
   * cannot each consume a full timeout budget. The timed-out promise may still
   * settle later; race attaches rejection handlers so it never becomes
   * unhandled.
   */
  async withStopTimeout<T>(
    promise: Promise<T>,
    deadline: StopDeadline,
    message: string,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          const remainingMs = Math.max(0, deadline.expiresAtMs - Date.now());
          timer = setTimeout(() => reject(new Error(message)), remainingMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async runSessionIdleWithTimeout(
    sessionId: string,
    messageId: string | undefined,
    deadline: StopDeadline,
  ): Promise<void> {
    await this.withStopTimeout(
      Promise.resolve().then(() => this.deps.onSessionIdle(sessionId, messageId)),
      deadline,
      `Stop timed out during session idle cleanup for ${sessionId}`,
    );
  }

  /**
   * Waits for the active turn completion up to the abort grace budget.
   * Returns true when the completion settled in time, false when the budget
   * expired (e.g. a stuck engine), so callers can distinguish a genuine
   * engine timeout from a stuck pre-start persistence/query transition.
   */
  async waitForActiveSettlement(active: ActiveTurn, deadline: StopDeadline): Promise<boolean> {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        active.completion.then(
          () => true,
          () => true,
        ),
        new Promise<boolean>((resolve) => {
          const remainingMs = Math.max(0, deadline.expiresAtMs - Date.now());
          graceTimer = setTimeout(() => resolve(false), remainingMs);
        }),
      ]);
    } finally {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    }
  }

  /**
   * A stop that timed out while the active turn was still between durable
   * persistence and engine start must not report success: the row may still be
   * `queued`/mid-transition and could be resurrected on restart. Surface the
   * timeout to the stop caller instead of silently succeeding.
   */
  recordPreStartTimeout(active: ActiveTurn, settled: boolean): void {
    if (settled || active.turn.executionStarted) return;
    active.turn.cancelError ??= new Error(`Stop timed out before turn ${active.messageId} started`);
  }

  async stopActive(sessionId: string, deadline: StopDeadline): Promise<boolean> {
    // Drop pending follow-ups first so the active turn's completion handler
    // cannot immediately start another turn while we are stopping.
    const dropped = this.queued.get(sessionId) ?? [];
    const droppedQueuedTurns = dropped.length > 0;
    let cancelError: unknown;
    let cleanupPromise: Promise<void> = Promise.resolve();
    if (droppedQueuedTurns) {
      const effectiveDropped = dropped.filter(
        (turn) => turn.ready && !turn.dropped && !turn.abortController.signal.aborted,
      ).length;
      this.queued.delete(sessionId);
      for (const turn of dropped) {
        turn.dropped = true;
        turn.abortController.abort();
        turn.resolveQueuedEvent?.(false);
      }
      const persistedIds = dropped
        .map((turn) => turn.persistedMessageId)
        .filter((id): id is string => typeof id === "string" && id.length > 0);
      const preparingTurns = dropped
        .map((turn) => turn.prepared)
        .filter((prepared): prepared is Promise<PreparedTurn> => Boolean(prepared));
      cleanupPromise = (async () => {
        let prepareError: unknown;
        let cancelCallError: unknown;
        try {
          // Wait for in-flight inserts to settle, then cancel every row they
          // may have persisted, so a restart cannot resurrect stopped prompts.
          // Both awaits are bounded: a permanently blocked database write must
          // reject the stop instead of keeping the session in `stopping`.
          if (preparingTurns.length > 0) {
            try {
              await this.withStopTimeout(
                Promise.allSettled(preparingTurns.map((prepared) => prepared.catch(() => {}))),
                deadline,
                "Stop timed out waiting for queued turn persistence",
              );
            } catch (err) {
              prepareError = err;
            }
          }
          try {
            await this.withStopTimeout(
              this.cancelPersistedTurns(sessionId, persistedIds),
              deadline,
              "Stop timed out cancelling queued turns",
            );
          } catch (err) {
            cancelCallError = err;
          }
          const asyncCancelError = dropped.find((turn) => turn.cancelError)?.cancelError;
          if (prepareError) throw prepareError;
          if (asyncCancelError) throw asyncCancelError;
          if (cancelCallError) throw cancelCallError;
        } catch (err) {
          cancelError = err;
        } finally {
          // Drop matching optimistic bubbles on connected clients even if the
          // durable cleanup failed; the error is still surfaced to the caller.
          this.deps.onQueueCleared?.(sessionId, effectiveDropped, { remaining: 0 });
        }
      })();
    }

    const active = this.active.get(sessionId);
    if (!active) {
      await cleanupPromise;
      if (cancelError) throw cancelError;
      return droppedQueuedTurns;
    }

    active.abortController.abort();
    // Engines normally settle within ~1s of the abort signal, but a stuck
    // completion must not block the stop (and the regenerate queued behind it)
    // forever. The engine already received the abort signal, so abandoning the
    // wait is safe: its completion handler skips persistence for aborted turns
    // and the identity guard below keeps it from touching a newer turn.
    const activeSettled = this.waitForActiveSettlement(active, deadline);
    // The first prompt is active immediately while its durable insert is still
    // in flight. Wait for preparation so cancellation failures propagate to the
    // stop request instead of being lost in the fire-and-forget enqueue path,
    // but bound the wait so a blocked database insert cannot hang the stop.
    const activePrepared = active.turn.prepared
      ? this.withStopTimeout(
          active.turn.prepared.catch(() => {}),
          deadline,
          `Stop timed out waiting for persistence of turn ${active.messageId}`,
        ).then(
          () => true,
          () => false,
        )
      : Promise.resolve(true);
    const [settled, preparedSettled] = await Promise.all([
      activeSettled,
      activePrepared,
      cleanupPromise,
    ]);
    this.recordPreStartTimeout(active, settled);
    if (!preparedSettled && !active.turn.executionStarted) {
      active.turn.cancelError ??= new Error(
        `Stop timed out before turn ${active.messageId} started`,
      );
    }

    if (this.active.get(sessionId)?.abortController === active.abortController) {
      this.active.delete(sessionId);
    }
    const activeError = active.turn.cancelError ?? active.turn.finalStateError;
    if (cancelError) throw cancelError;
    if (activeError) throw activeError;
    return true;
  }

  startNext(sessionId: string): void {
    if (this.stopping.has(sessionId)) return;
    if (this.active.has(sessionId)) return;

    const next = this.queued.get(sessionId)?.shift();
    if (!next) {
      this.queued.delete(sessionId);
      return;
    }
    if (next.abortController.signal.aborted) {
      this.startNext(sessionId);
      return;
    }

    const completion = (async () => {
      try {
        await this.runTurn(next);
      } catch (err) {
        if (!next.abortController.signal.aborted) {
          try {
            await this.deps.onTurnError(sessionId, err);
          } catch {
            // Never let error reporting abort the queue's finally cleanup.
          }
        }
      } finally {
        const active = this.active.get(sessionId);
        if (active?.abortController === next.abortController) {
          this.active.delete(sessionId);
        }
        this.startNext(sessionId);
      }
    })();

    this.active.set(sessionId, {
      messageId: next.assistantMessageId,
      abortController: next.abortController,
      completion,
      turn: next,
    });
  }

  async runTurn(turn: QueuedTurn): Promise<void> {
    let session: Session | null;
    try {
      if (turn.prepared) {
        let prepared: PreparedTurn;
        try {
          prepared = await turn.prepared;
        } catch {
          // The enqueue caller received the persistence error; never run a turn
          // whose durable acceptance failed.
          return;
        }
        if (!prepared.run || turn.dropped) return;
        if (prepared.persistedMessageId) {
          turn.persistedMessageId = prepared.persistedMessageId;
        }
      }

      // A turn that waited in the queue is now executing: its user message is
      // persisted (or about to be marked running) by this point, so clients can
      // stop treating its bubble as optimistic-only. `remaining` is the
      // authoritative queue depth behind it.
      if (turn.wasQueued) {
        this.deps.onTurnStarted?.(turn.sessionId, {
          messageId: turn.assistantMessageId,
          remaining: this.effectiveQueuedTurns(turn.sessionId).length,
        });
      }

      session = await this.deps.getSession(turn.sessionId);
      if (!session) {
        if (turn.persistedMessageId) {
          try {
            await this.cancelPersistedTurns(turn.sessionId, [turn.persistedMessageId]);
          } catch (err) {
            if (turn.abortController.signal.aborted) turn.cancelError ??= err;
            throw err;
          }
        }
        return;
      }
      if (turn.abortController.signal.aborted) {
        await this.markPersistedTurnFinalState(turn, "cancelled");
        return;
      }

      try {
        await this.deps.validateTurnIntent?.(session, turn.intent);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await this.markPersistedTurnFinalState(turn, "failed", {
          rejectedAt: new Date().toISOString(),
          rejectionReason: message,
          autoResumeBlocked: true,
          error: { type: "TURN_REJECTED", message },
        });
        throw err;
      }
      if (turn.abortController.signal.aborted) {
        await this.markPersistedTurnFinalState(turn, "cancelled");
        return;
      }

      if (turn.persistedMessageId) {
        await this.deps.markTurnState?.(turn.persistedMessageId, "running", {
          startedAt: new Date().toISOString(),
        });
      } else {
        await this.deps.appendUserMessage(session, turn.intent, turn.assistantMessageId);
      }
      if (turn.abortController.signal.aborted) {
        await this.markPersistedTurnFinalState(turn, "cancelled");
        return;
      }
    } catch (err) {
      // A stop raced a pre-start step (session query, running transition). The
      // engine never ran, so the persisted row must be finalized as cancelled
      // and the failure surfaced to the stop instead of reporting success.
      if (turn.abortController.signal.aborted) {
        turn.cancelError ??= err;
        await this.markPersistedTurnFinalState(turn, "cancelled", {
          cancelledAt: new Date().toISOString(),
        });
      }
      throw err;
    }

    turn.executionStarted = true;
    try {
      await this.deps.runTurn(
        session!,
        turn.intent,
        turn.assistantMessageId,
        turn.abortController.signal,
      );
      const finalState: DurableTurnState = turn.abortController.signal.aborted
        ? "cancelled"
        : "completed";
      await this.markPersistedTurnFinalState(turn, finalState, {
        completedAt: new Date().toISOString(),
      });
    } catch (err) {
      const finalState: DurableTurnState = turn.abortController.signal.aborted
        ? "cancelled"
        : "failed";
      await this.markPersistedTurnFinalState(turn, finalState, {
        completedAt: new Date().toISOString(),
      });
      throw err;
    }
  }
}
