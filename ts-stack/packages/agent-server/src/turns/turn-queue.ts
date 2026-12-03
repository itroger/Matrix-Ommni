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
  appendUserMessage: (session: Session, input: SendMessageRequest) => Promise<void>;
  /** Runs one engine turn. Must resolve/reject when the turn is finished. */
  runTurn: TurnRunner;
  /** Reports engine failures without aborting the rest of the queue. */
  onTurnError: (sessionId: string, err: unknown) => void;
  /**
   * Runs once a session has no active turn (abort/delete/truncate). May persist
   * a partial answer, so the queue awaits it before letting maintenance run.
   */
  onSessionIdle: (sessionId: string) => void | Promise<void>;
}

interface QueuedTurn {
  sessionId: string;
  input: SendMessageRequest;
  assistantMessageId: string;
  abortController: AbortController;
}

interface ActiveTurn {
  abortController: AbortController;
  completion: Promise<void>;
}

/** Raised when abort/truncate/delete is already running for a session. */
export class SessionBusyError extends Error {
  constructor(readonly sessionId: string) {
    super(`Session ${sessionId} is busy stopping or being modified`);
    this.name = "SessionBusyError";
  }
}

/**
 * Per-session FIFO turn queue.
 *
 * - Only one engine turn may run per session at a time (prevents concurrent
 *   OpenCode prompts from interleaving streams on the same remote session).
 * - Follow-up messages are queued instead of racing the active turn.
 * - `runExclusive` stops the active turn, drops queued turns, blocks new
 *   enqueues, and runs maintenance (truncate/delete) without races.
 */
export class SessionTurnQueue {
  private readonly active = new Map<string, ActiveTurn>();
  private readonly queued = new Map<string, QueuedTurn[]>();
  private readonly stopping = new Set<string>();

  constructor(private readonly deps: TurnQueueDeps) {}

  isStopping(sessionId: string): boolean {
    return this.stopping.has(sessionId);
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
    queue.push({
      sessionId,
      input,
      assistantMessageId,
      abortController: new AbortController(),
    });
    this.queued.set(sessionId, queue);
    this.startNext(sessionId);
    return true;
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
    const droppedQueuedTurns = (this.queued.get(sessionId)?.length ?? 0) > 0;
    this.queued.delete(sessionId);

    const active = this.active.get(sessionId);
    if (!active) return droppedQueuedTurns;

    active.abortController.abort();
    await active.completion.catch(() => {});

    // The completion handler only deletes its own entry, but guard the identity
    // anyway so a future turn can never be removed by a stale abort.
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

    const completion = (async () => {
      try {
        await this.runTurn(next);
      } catch (err) {
        if (!next.abortController.signal.aborted) {
          this.deps.onTurnError(sessionId, err);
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

    await this.deps.appendUserMessage(session, turn.input);
    if (turn.abortController.signal.aborted) return;

    await this.deps.runTurn(
      session,
      turn.input,
      turn.assistantMessageId,
      turn.abortController.signal,
    );
  }
}
