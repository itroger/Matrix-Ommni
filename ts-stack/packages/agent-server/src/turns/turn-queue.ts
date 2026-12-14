import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";

export type TurnRunner = (
  session: Session,
  input: SendMessageRequest,
  assistantMessageId: string,
  signal: AbortSignal,
) => Promise<void>;

export interface TurnQueueDeps {
  /** Re-loads the session at execution time so deleted sessions are skipped. */
  getSession: (sessionId: string) => Promise<Session | null>;
  /** Persists the user message immediately before the engine turn starts. */
  appendUserMessage: (session: Session, input: SendMessageRequest, turnId: string) => Promise<void>;
  /** Runs one engine turn. Must resolve/reject when the turn is finished. */
  runTurn: TurnRunner;
  /** Reports engine failures without aborting the rest of the queue. */
  onTurnError: (sessionId: string, err: unknown) => void | Promise<void>;
  /**
   * Runs once a session has no active turn (abort/delete/truncate). May persist
   * a partial answer, so the queue awaits it before letting maintenance run.
   */
  onSessionIdle: (sessionId: string) => void | Promise<void>;
  /**
   * Fired when a prompt is accepted but queued behind the active turn. The
   * user message is NOT persisted yet, so clients must keep (or create) an
   * optimistic bubble until `onTurnStarted`/`onQueueCleared` reconciles it.
   */
  onTurnQueued?: (
    sessionId: string,
    info: {
      messageId: string;
      content: string;
      platform: SendMessageRequest["platform"];
      position: number;
    },
  ) => void;
  /**
   * Fired when a queued turn leaves the queue and starts executing. Its user
   * message is persisted (or about to be) by this point. `remaining` is the
   * authoritative queue depth behind the started turn.
   */
  onTurnStarted?: (
    sessionId: string,
    info: { messageId: string; remaining: number },
  ) => void;
  /**
   * Fired when a stop (abort/truncate/delete) drops queued turns. Those user
   * messages were never persisted, so clients must drop the matching
   * optimistic bubbles instead of leaving stale entries behind.
   */
  onQueueCleared?: (sessionId: string, droppedCount: number) => void;
}

interface QueuedTurn {
  sessionId: string;
  input: SendMessageRequest;
  assistantMessageId: string;
  abortController: AbortController;
  /** Epoch ms when the HTTP layer accepted the turn. */
  enqueuedAtMs: number;
  /** True when the turn waited behind an active/queued turn before executing. */
  wasQueued: boolean;
  /** Optional per-turn overrides (used for OpenCode session.command / session.skill). */
  appendUserMessageOverride?: (session: Session) => Promise<void>;
  runTurnOverride?: (
    session: Session,
    assistantMessageId: string,
    signal: AbortSignal,
  ) => Promise<void>;
}

interface ActiveTurn {
  abortController: AbortController;
  completion: Promise<void>;
}

export interface SessionTurnQueueOptions {
  /**
   * How long a competing stop (abort/truncate/delete) is awaited before
   * raising `SessionBusyError`. "Stop then immediately regenerate" is a normal
   * human sequence, so a short settle window removes the spurious 409s.
   */
  stopSettleTimeoutMs?: number;
  stopSettlePollMs?: number;
  /**
   * How long the engine turn is given to settle after its abort signal before
   * the stop gives up waiting. A stuck engine completion must not block the
   * abort HTTP call (and the regenerate queued behind it) forever.
   */
  abortGraceMs?: number;
}

/** Raised when abort/truncate/delete is already running for a session. */
export class SessionBusyError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} is busy stopping or being modified`);
    this.name = "SessionBusyError";
  }
}

/**
 * Per-session FIFO turn queue (Matrix product-layer orchestration).
 *
 * Responsibility boundary:
 * - Owns multi-device FIFO ordering, queued-turn notifications, optimistic UI
 *   reconciliation, and exclusive maintenance (`truncate` / `delete`).
 * - Delegates actual agent execution, cancellation (`AbortSignal`), and durable
 *   resumable runs to Mastra's native runtime (`Agent.stream()`, Harness,
 *   and `DurableAgent`).
 */
export class SessionTurnQueue {
  private readonly active = new Map<string, ActiveTurn>();
  private readonly queued = new Map<string, QueuedTurn[]>();
  private readonly stopping = new Set<string>();
  private readonly stopSettleTimeoutMs: number;
  private readonly stopSettlePollMs: number;
  private readonly abortGraceMs: number;

  constructor(
    private readonly deps: TurnQueueDeps,
    options?: SessionTurnQueueOptions,
  ) {
    this.stopSettleTimeoutMs = options?.stopSettleTimeoutMs ?? 10_000;
    this.stopSettlePollMs = options?.stopSettlePollMs ?? 25;
    this.abortGraceMs = options?.abortGraceMs ?? 8_000;
  }

  isStopping(sessionId: string): boolean {
    return this.stopping.has(sessionId);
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

  hasPendingTurns(sessionId: string): boolean {
    return this.active.has(sessionId) || (this.queued.get(sessionId)?.length ?? 0) > 0;
  }

  /** Active turn plus queued follow-ups for observability/debugging. */
  pendingCount(sessionId: string): number {
    return (this.active.has(sessionId) ? 1 : 0) + (this.queued.get(sessionId)?.length ?? 0);
  }

  /**
   * Accepts a message for execution. Returns `false` when the session is being
   * stopped/truncated/deleted, in which case the caller should reject the request.
   */
  enqueue(sessionId: string, input: SendMessageRequest, assistantMessageId: string): boolean {
    // Re-check immediately before mutating the queue: callers may have awaited
    // a DB read between their first busy check and this call.
    if (this.stopping.has(sessionId)) return false;

    const queue = this.queued.get(sessionId) ?? [];
    // Queued behind an active turn (or an earlier queued one): the user message
    // is persisted only when this turn starts, so tell clients to keep their
    // optimistic bubble and stay in the "running" state.
    const wasQueued = this.active.has(sessionId) || queue.length > 0;
    queue.push({
      sessionId,
      input,
      assistantMessageId,
      abortController: new AbortController(),
      enqueuedAtMs: Date.now(),
      wasQueued,
    });
    this.queued.set(sessionId, queue);
    if (wasQueued) {
      this.deps.onTurnQueued?.(sessionId, {
        messageId: assistantMessageId,
        content: input.content,
        platform: input.platform,
        position: queue.length,
      });
    }
    this.startNext(sessionId);
    return true;
  }

  /**
   * Accepts a custom session turn (such as OpenCode `session.command` or
   * `session.skill` with `resume: true`) on the same per-session FIFO queue.
   */
  enqueueCustom(
    sessionId: string,
    displayInput: { content: string; platform: SendMessageRequest["platform"] },
    assistantMessageId: string,
    handlers: {
      appendUserMessage?: (session: Session) => Promise<void>;
      runTurn: (session: Session, assistantMessageId: string, signal: AbortSignal) => Promise<void>;
    },
  ): boolean {
    if (this.stopping.has(sessionId)) return false;

    const queue = this.queued.get(sessionId) ?? [];
    const wasQueued = this.active.has(sessionId) || queue.length > 0;
    queue.push({
      sessionId,
      input: {
        content: displayInput.content,
        platform: displayInput.platform,
      },
      assistantMessageId,
      abortController: new AbortController(),
      enqueuedAtMs: Date.now(),
      wasQueued,
      appendUserMessageOverride: handlers.appendUserMessage,
      runTurnOverride: handlers.runTurn,
    });
    this.queued.set(sessionId, queue);
    if (wasQueued) {
      this.deps.onTurnQueued?.(sessionId, {
        messageId: assistantMessageId,
        content: displayInput.content,
        platform: displayInput.platform,
        position: queue.length,
      });
    }
    this.startNext(sessionId);
    return true;
  }

  /** Snapshot of turns accepted but not yet executing, for session restore. */
  queuedSnapshot(sessionId: string): Array<{
    messageId: string;
    content: string;
    platform: SendMessageRequest["platform"];
    enqueuedAt: string;
  }> {
    return (this.queued.get(sessionId) ?? []).map((turn) => ({
      messageId: turn.assistantMessageId,
      content: turn.input.content,
      platform: turn.input.platform,
      enqueuedAt: new Date(turn.enqueuedAtMs).toISOString(),
    }));
  }

  /** Stops the active turn (if any) and drops all queued follow-ups. */
  async abort(sessionId: string): Promise<boolean> {
    const { aborted } = await this.runExclusive(sessionId, async () => undefined);
    return aborted;
  }

  /**
   * Serializes a destructive session operation with engine turns:
   * stop + drop queue -> block new enqueues -> run `fn` -> unblock.
   */
  async runExclusive<T>(
    sessionId: string,
    fn: (aborted: boolean) => Promise<T>,
  ): Promise<{ aborted: boolean; value: T }> {
    // A user that just pressed "stop" often immediately presses "regenerate":
    // wait for the in-flight stop to finish instead of failing with 409.
    await this.waitForStopToSettle(sessionId);
    // Two callers can wake up from the wait together; the first one to grab
    // the lock wins and the loser fails fast (it will succeed on retry).
    if (this.stopping.has(sessionId)) throw new SessionBusyError(sessionId);
    this.stopping.add(sessionId);

    try {
      const aborted = await this.stopActive(sessionId);
      const value = await fn(aborted);
      return { aborted, value };
    } finally {
      // `fn` may need the live snapshot (e.g. to persist partial output), so
      // only release it after maintenance has finished. Always unblock the
      // session even if the idle hook fails.
      try {
        await this.deps.onSessionIdle(sessionId);
      } finally {
        this.stopping.delete(sessionId);
      }
    }
  }

  private async stopActive(sessionId: string): Promise<boolean> {
    // Drop pending follow-ups first so the active turn's completion handler
    // cannot immediately start another turn while we are stopping.
    const dropped = this.queued.get(sessionId) ?? [];
    const droppedQueuedTurns = dropped.length > 0;
    if (droppedQueuedTurns) {
      this.queued.delete(sessionId);
      // Their user messages were never persisted; clients must remove the
      // matching optimistic bubbles.
      this.deps.onQueueCleared?.(sessionId, dropped.length);
    }

    const active = this.active.get(sessionId);
    if (!active) return droppedQueuedTurns;

    active.abortController.abort();
    // Engines normally settle within ~1s of the abort signal, but a stuck
    // completion must not block the stop (and the regenerate queued behind it)
    // forever. The engine already received the abort signal, so abandoning the
    // wait is safe: its completion handler skips persistence for aborted turns
    // and the identity guard below keeps it from touching a newer turn.
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      active.completion.catch(() => {}),
      new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, this.abortGraceMs);
      }),
    ]).finally(() => {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
    });

    if (this.active.get(sessionId)?.abortController === active.abortController) {
      this.active.delete(sessionId);
    }
    return true;
  }

  private startNext(sessionId: string): void {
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

    // A turn that waited in the queue is now executing: its user message is
    // persisted right below, so clients can stop treating its bubble as
    // optimistic-only. `remaining` is the authoritative queue depth behind it.
    if (next.wasQueued) {
      this.deps.onTurnStarted?.(sessionId, {
        messageId: next.assistantMessageId,
        remaining: this.queued.get(sessionId)?.length ?? 0,
      });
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
      abortController: next.abortController,
      completion,
    });
  }

  private async runTurn(turn: QueuedTurn): Promise<void> {
    const session = await this.deps.getSession(turn.sessionId);
    if (!session) return;
    if (turn.abortController.signal.aborted) return;

    if (turn.appendUserMessageOverride) {
      await turn.appendUserMessageOverride(session);
    } else {
      await this.deps.appendUserMessage(session, turn.input, turn.assistantMessageId);
    }
    if (turn.abortController.signal.aborted) return;

    if (turn.runTurnOverride) {
      await turn.runTurnOverride(session, turn.assistantMessageId, turn.abortController.signal);
    } else {
      await this.deps.runTurn(
        session,
        turn.input,
        turn.assistantMessageId,
        turn.abortController.signal,
      );
    }
  }
}
