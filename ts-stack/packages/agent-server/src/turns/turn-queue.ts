import type { Message, SendMessageRequest, Session } from "@matrix-agent/shared-types";

export type DurableTurnState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface EnqueueDurableResult {
  accepted: boolean;
  deduplicated?: boolean;
  messageId: string;
}

/**
 * Created synchronously when a send request enters the HTTP layer, before any
 * awaits (session lookup, JSON parsing, stop settling). A stop cancels every
 * admission created before it, so a message that arrived before the user's
 * stop cannot slip in after the stop finishes and start running.
 */
export interface MessageAdmission {
  readonly sessionId: string;
  cancelled: boolean;
}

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
  onSessionIdle: (sessionId: string, messageId?: string) => void | Promise<void>;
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
   * messages were never persisted (or their queued rows were deleted), so
   * clients must drop the matching optimistic bubbles instead of leaving stale
   * entries behind. A targeted cancellation includes `messageId` so clients
   * remove exactly that bubble instead of assuming the dropped turns are the
   * queue tail, and `remaining` carries the authoritative queue depth.
   */
  onQueueCleared?: (
    sessionId: string,
    droppedCount: number,
    info?: { messageId?: string; remaining?: number },
  ) => void;
  /**
   * Durable queue persistence: inserts the user message into PostgreSQL with
   * `metadata.turnState = "queued"` BEFORE the HTTP layer returns 202.
   */
  persistQueuedMessage?: (
    session: Session,
    input: SendMessageRequest,
    turnId: string,
    clientRequestId?: string,
    options?: { enqueuedAt: string },
  ) => Promise<{ id: string }>;
  /**
   * Transitions a durably persisted user message's `metadata.turnState`
   * (`queued` -> `running` -> `completed` | `failed` | `cancelled` | `interrupted`).
   */
  markTurnState?: (
    messageId: string,
    state: DurableTurnState,
    extraMetadata?: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Deletes unstarted durably-queued user message rows when a stop/truncate
   * clears the queue.
   */
  dropQueuedMessages?: (sessionId: string, messageIds: string[]) => Promise<void>;
  /**
   * Looks up a previously accepted request by `(sessionId, clientRequestId)`
   * for request idempotency across retries and server restarts.
   */
  findByClientRequestId?: (
    sessionId: string,
    clientRequestId: string,
  ) => Promise<{ turnId: string; messageId: string } | null>;
  /**
   * Loads all user messages still in `queued` or `running` state at startup
   * for crash recovery.
   */
  listPendingTurnMessages?: () => Promise<Message[]>;
  /**
   * Records an explicit interrupted assistant marker for a turn that was
   * `running` when the server crashed, so the user sees why it stopped and can
   * regenerate without blindly re-executing side-effectful tools.
   */
  recordInterruptedTurn?: (
    sessionId: string,
    userMessage: Message,
    turnId: string,
  ) => Promise<void>;
}

interface PreparedTurn {
  run: boolean;
  persistedMessageId?: string;
}

interface QueuedTurn {
  sessionId: string;
  input: SendMessageRequest;
  assistantMessageId: string;
  /** Persisted DB row ID when created via `enqueueDurable` or recovered. */
  persistedMessageId?: string;
  /**
   * Resolves once an enqueue-time persistence step has finished. The slot is
   * reserved in the FIFO queue synchronously when the request arrives, so
   * concurrent DB writes cannot reorder execution. The engine turn does not
   * start until this promise settles.
   */
  prepared?: Promise<PreparedTurn>;
  /** Set when a stop drops this turn before it executes. */
  dropped?: boolean;
  /** Async persistence cancellation error captured while preparing this turn. */
  cancelError?: unknown;
  /** Failure to durably mark this turn `cancelled` when its stop settled. */
  finalStateError?: unknown;
  /**
   * True once persistence/session lookup/running-state transition have all
   * completed and the engine turn is about to start. A stop that times out
   * before this point must fail instead of reporting success: the persisted
   * row may still be `queued` or mid-transition and could resurrect on restart.
   */
  executionStarted: boolean;
  abortController: AbortController;
  /** Epoch ms when the HTTP layer accepted the turn. */
  enqueuedAtMs: number;
  /** True when the turn waited behind an active/queued turn before executing. */
  wasQueued: boolean;
  /**
   * True once the turn is durably accepted and safe to expose in session
   * snapshots / execute. Durable turns stay false while their insert is pending.
   */
  ready: boolean;
  /** Queue position captured at push time for deferred `onTurnQueued` emission. */
  queuedPosition?: number;
  /** Resolves the ordered queued-event chain entry once persistence settles. */
  resolveQueuedEvent?: (emit: boolean) => void;
  /** Optional per-turn overrides (used for OpenCode session.command / session.skill). */
  appendUserMessageOverride?: (session: Session) => Promise<void>;
  runTurnOverride?: (
    session: Session,
    assistantMessageId: string,
    signal: AbortSignal,
  ) => Promise<void>;
}

interface ActiveTurn {
  messageId: string;
  abortController: AbortController;
  completion: Promise<void>;
  turn: QueuedTurn;
}

interface StopDeadline {
  expiresAtMs: number;
}

export interface AbortOptions {
  /** When set, only cancel this specific turn (conditional/late stop safety). */
  messageId?: string;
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

/**
 * Authoritative durable enqueue time for crash recovery. `metadata.enqueuedAt`
 * is stamped synchronously at admission before any DB await, so it reflects
 * arrival order even when concurrent inserts finish out of order. Legacy rows
 * without it fall back to `createdAt`.
 */
function pendingEnqueuedAtMs(msg: Message): number {
  const meta = (msg.metadata ?? {}) as Record<string, unknown>;
  if (typeof meta.enqueuedAt === "string") {
    const parsed = Date.parse(meta.enqueuedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const created = Date.parse(msg.createdAt);
  return Number.isFinite(created) ? created : 0;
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
  /** In-flight idempotency promises keyed by `${sessionId}:${clientRequestId}`. */
  private readonly inflightRequests = new Map<string, Promise<EnqueueDurableResult>>();
  /** Send requests that have entered the HTTP layer but not finished enqueueing. */
  private readonly admissions = new Map<string, Set<MessageAdmission>>();
  private readonly stopSettleTimeoutMs: number;
  private readonly stopSettlePollMs: number;
  private readonly abortGraceMs: number;
  /** Monotonic acceptance timestamp; preserves arrival FIFO across concurrent DB writes. */
  private lastEnqueuedAtMs = 0;
  /** Blocks new durable enqueues until startup crash recovery has restored old turns. */
  private recoveryBarrier: Promise<void> | null = null;
  /** Global stop counter + per-session last stop, used to cancel recovery/enqueue races. */
  private stopSequence = 0;
  private readonly lastSessionStopSeq = new Map<string, number>();
  /** Serializes deferred `onTurnQueued` broadcasts in arrival order per session. */
  private readonly queuedEventChains = new Map<string, Promise<void>>();
  /** Tracks crash-recovery rows cancelled by a concurrent stop, per session. */
  private readonly recoveryStoppedSessions = new Map<string, number>();
  /** Persistence cancellation failures encountered during recovery, per session. */
  private readonly recoveryStopErrors = new Map<string, unknown>();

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

  /** Strictly increasing wall-clock ms so same-ms prompts keep arrival order. */
  private nextEnqueuedAtMs(): number {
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

  private cancelAdmissions(sessionId: string): void {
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
  private effectiveQueuedTurns(sessionId: string): QueuedTurn[] {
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

  /**
   * Durably accepts a message:
   * 1. Deduplicates retries via `clientRequestId` (in-flight + PostgreSQL).
   * 2. Persists the user message with `turnState = "queued"` BEFORE returning
   *    `accepted: true`, so accepted turns survive server crashes/restarts.
   * 3. Rolls back the persisted queued row if a concurrent stop raced in.
   */
  async enqueueDurable(
    session: Session,
    input: SendMessageRequest,
    assistantMessageId: string,
    options?: { clientRequestId?: string; admission?: MessageAdmission },
  ): Promise<EnqueueDurableResult> {
    const clientRequestId = options?.clientRequestId?.trim() || input.clientRequestId?.trim();
    const dedupKey = clientRequestId ? `${session.id}:${clientRequestId}` : null;
    const admission = options?.admission;

    if (dedupKey) {
      const inflight = this.inflightRequests.get(dedupKey);
      if (inflight) {
        const res = await inflight;
        return { ...res, deduplicated: true };
      }
    }

    if (admission?.cancelled || this.stopping.has(session.id)) {
      return { accepted: false, messageId: assistantMessageId };
    }

    // Requests arriving while a restart is still restoring previously accepted
    // queued turns must wait, so recovered turns keep their place at the front.
    if (this.recoveryBarrier) {
      const stopSeqAtWait = this.lastSessionStopSeq.get(session.id) ?? 0;
      await this.recoveryBarrier;
      if (
        admission?.cancelled ||
        this.stopping.has(session.id) ||
        (this.lastSessionStopSeq.get(session.id) ?? 0) !== stopSeqAtWait
      ) {
        return { accepted: false, messageId: assistantMessageId };
      }
      // Concurrent retries that all waited on the recovery barrier must
      // re-check the in-flight map; otherwise both would write a duplicate row.
      if (dedupKey) {
        const inflightAfterRecovery = this.inflightRequests.get(dedupKey);
        if (inflightAfterRecovery) {
          const res = await inflightAfterRecovery;
          return { ...res, deduplicated: true };
        }
      }
    }

    const enqueuedAtMs = this.nextEnqueuedAtMs();

    // Reserve the FIFO slot synchronously before awaiting persistence. When
    // several prompts arrive concurrently, their queue order is their arrival
    // order even if the PostgreSQL inserts finish out of order. The turn's
    // runner awaits `prepared` before touching the row or starting the engine.
    let settlePrepared!: (value: PreparedTurn) => void;
    const prepared = new Promise<PreparedTurn>((resolve) => {
      settlePrepared = resolve;
    });
    const turn = this.pushToQueue(session.id, input, assistantMessageId, {
      prepared,
      enqueuedAtMs,
      ready: false,
      // Do not broadcast a queued bubble until durable persistence succeeds;
      // otherwise a failed insert leaves clients with a ghost optimistic entry.
      deferQueuedEvent: true,
    });

    const work = (async (): Promise<EnqueueDurableResult> => {
      try {
        if (clientRequestId && this.deps.findByClientRequestId) {
          const existing = await this.deps.findByClientRequestId(session.id, clientRequestId);
          if (existing) {
            turn.dropped = true;
            this.removeQueuedTurn(session.id, turn);
            settlePrepared({ run: false });
            return {
              accepted: true,
              deduplicated: true,
              messageId: existing.turnId,
            };
          }
        }

        let persistedMessageId: string | undefined;
        if (this.deps.persistQueuedMessage) {
          try {
            const persisted = await this.deps.persistQueuedMessage(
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
            if (clientRequestId && this.deps.findByClientRequestId) {
              const existing = await this.deps
                .findByClientRequestId(session.id, clientRequestId)
                .catch(() => null);
              if (existing) {
                turn.dropped = true;
                this.removeQueuedTurn(session.id, turn);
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
          this.stopping.has(session.id)
        ) {
          turn.dropped = true;
          this.removeQueuedTurn(session.id, turn);
          if (persistedMessageId) {
            try {
              await this.cancelPersistedTurns(session.id, [persistedMessageId]);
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
        this.removeQueuedTurn(session.id, turn);
        settlePrepared({ run: false });
        throw err;
      }
    })();

    if (dedupKey) {
      this.inflightRequests.set(dedupKey, work);
      try {
        return await work;
      } finally {
        if (this.inflightRequests.get(dedupKey) === work) {
          this.inflightRequests.delete(dedupKey);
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
  async recoverPendingTurns(): Promise<{
    recoveredQueued: number;
    markedInterrupted: number;
  }> {
    const task = this.recoverPendingTurnsInternal();
    // Swallow rejection only for waiters: callers of recoverPendingTurns still
    // receive the original error from `task`.
    const barrier = task.then(
      () => undefined,
      () => undefined,
    );
    this.recoveryBarrier = barrier;
    try {
      return await task;
    } finally {
      if (this.recoveryBarrier === barrier) this.recoveryBarrier = null;
    }
  }

  private async recoverPendingTurnsInternal(): Promise<{
    recoveredQueued: number;
    markedInterrupted: number;
  }> {
    if (!this.deps.listPendingTurnMessages) {
      return { recoveredQueued: 0, markedInterrupted: 0 };
    }

    const recoveryStartStopSeq = this.stopSequence;
    const pending = [...(await this.deps.listPendingTurnMessages())].sort((a, b) => {
      return pendingEnqueuedAtMs(a) - pendingEnqueuedAtMs(b);
    });
    let recoveredQueued = 0;
    let markedInterrupted = 0;

    for (const msg of pending) {
      const meta = (msg.metadata ?? {}) as Record<string, unknown>;
      const turnState = meta.turnState;
      const turnId =
        typeof meta.turnId === "string" && meta.turnId.length > 0
          ? meta.turnId
          : crypto.randomUUID();

      if (turnState === "running") {
        await this.deps.markTurnState?.(msg.id, "interrupted", {
          interruptedReason: "server_restart",
          interruptedAt: new Date().toISOString(),
        });
        await this.deps.recordInterruptedTurn?.(msg.sessionId, msg, turnId);
        markedInterrupted += 1;
        continue;
      }

      if (turnState === "queued") {
        // A stop/abort/delete issued after recovery started supersedes any
        // queued rows not yet restored. Cancel them durably instead of
        // re-enqueueing them after the stop finishes.
        if ((this.lastSessionStopSeq.get(msg.sessionId) ?? 0) > recoveryStartStopSeq) {
          try {
            await this.cancelPersistedTurns(msg.sessionId, [msg.id]);
            this.recoveryStoppedSessions.set(
              msg.sessionId,
              (this.recoveryStoppedSessions.get(msg.sessionId) ?? 0) + 1,
            );
          } catch (cancelError) {
            this.recoveryStopErrors.set(msg.sessionId, cancelError);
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
        this.lastEnqueuedAtMs = Math.max(this.lastEnqueuedAtMs, enqueuedAtMs);
        this.pushToQueue(msg.sessionId, recoveredInput, turnId, {
          persistedMessageId: msg.id,
          enqueuedAtMs,
        });
        recoveredQueued += 1;
      }
    }

    return { recoveredQueued, markedInterrupted };
  }

  /**
   * Accepts a message for execution. Returns `false` when the session is being
   * stopped/truncated/deleted, in which case the caller should reject the request.
   */
  enqueue(sessionId: string, input: SendMessageRequest, assistantMessageId: string): boolean {
    // Re-check immediately before mutating the queue: callers may have awaited
    // a DB read between their first busy check and this call.
    if (this.stopping.has(sessionId)) return false;

    this.pushToQueue(sessionId, input, assistantMessageId);
    return true;
  }

  private removeQueuedTurn(sessionId: string, turn: QueuedTurn): void {
    turn.resolveQueuedEvent?.(false);
    const queue = this.queued.get(sessionId);
    if (!queue) return;
    const index = queue.indexOf(turn);
    if (index === -1) return;
    queue.splice(index, 1);
    if (queue.length === 0) this.queued.delete(sessionId);
  }

  private announceQueuedTurn(sessionId: string, turn: QueuedTurn): void {
    const effective = this.effectiveQueuedTurns(sessionId);
    const index = effective.indexOf(turn);
    this.deps.onTurnQueued?.(sessionId, {
      messageId: turn.assistantMessageId,
      content: turn.input.content,
      platform: turn.input.platform,
      position: index >= 0 ? index + 1 : (turn.queuedPosition ?? 1),
    });
  }

  /**
   * Broadcast a queue lifecycle event in arrival order relative to deferred
   * `turn.queued` events. When no queued event is pending it fires immediately
   * so a targeted cancellation is observable as soon as the stop settles.
   */
  private enqueueQueueEvent(sessionId: string, emit: () => void): void {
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

  private pushToQueue(
    sessionId: string,
    input: SendMessageRequest,
    assistantMessageId: string,
    options?: {
      persistedMessageId?: string;
      enqueuedAtMs?: number;
      prepared?: Promise<PreparedTurn>;
      ready?: boolean;
      deferQueuedEvent?: boolean;
      appendUserMessageOverride?: (session: Session) => Promise<void>;
      runTurnOverride?: (
        session: Session,
        assistantMessageId: string,
        signal: AbortSignal,
      ) => Promise<void>;
    },
  ): QueuedTurn {
    const queue = this.queued.get(sessionId) ?? [];
    const wasQueued = this.active.has(sessionId) || queue.length > 0;
    const turn: QueuedTurn = {
      sessionId,
      input,
      assistantMessageId,
      persistedMessageId: options?.persistedMessageId,
      prepared: options?.prepared,
      executionStarted: false,
      abortController: new AbortController(),
      enqueuedAtMs: options?.enqueuedAtMs ?? this.nextEnqueuedAtMs(),
      wasQueued,
      ready: options?.ready ?? true,
      ...(options?.appendUserMessageOverride
        ? { appendUserMessageOverride: options.appendUserMessageOverride }
        : {}),
      ...(options?.runTurnOverride ? { runTurnOverride: options.runTurnOverride } : {}),
    };
    queue.push(turn);
    this.queued.set(sessionId, queue);
    if (wasQueued) {
      turn.queuedPosition = queue.length;
      const shouldChain = Boolean(options?.deferQueuedEvent) || this.queuedEventChains.has(sessionId);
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
    this.pushToQueue(
      sessionId,
      { content: displayInput.content, platform: displayInput.platform },
      assistantMessageId,
      {
        ready: true,
        appendUserMessageOverride: handlers.appendUserMessage,
        runTurnOverride: handlers.runTurn,
      },
    );
    return true;
  }

  /** Snapshot of turns accepted but not yet executing, for session restore. */
  queuedSnapshot(sessionId: string): Array<{
    messageId: string;
    content: string;
    platform: SendMessageRequest["platform"];
    enqueuedAt: string;
  }> {
    return this.effectiveQueuedTurns(sessionId).map((turn) => ({
      messageId: turn.assistantMessageId,
      content: turn.input.content,
      platform: turn.input.platform,
      enqueuedAt: new Date(turn.enqueuedAtMs).toISOString(),
    }));
  }

  /** Stops the active turn (if any) and drops all queued follow-ups. */
  async abort(sessionId: string, target?: string | AbortOptions): Promise<boolean> {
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
      return this.cancelTurn(sessionId, rawMessageId.trim());
    }
    const { aborted } = await this.runExclusive(sessionId, async () => undefined);
    return aborted;
  }

  /**
   * Conditional cancellation of one specific turn. It only affects the turn
   * matching `messageId`, so a stale/late stop request can never cancel a newer
   * active or queued task.
   */
  async cancelTurn(sessionId: string, messageId: string): Promise<boolean> {
    await this.waitForStopToSettle(sessionId);

    const deadline = this.createStopDeadline();
    const queue = this.queued.get(sessionId);
    const queuedIndex = queue?.findIndex((turn) => turn.assistantMessageId === messageId) ?? -1;
    if (queue && queuedIndex >= 0) {
      const turn = queue[queuedIndex]!;
      const wasEffective =
        turn.ready && !turn.dropped && !turn.abortController.signal.aborted;
      turn.dropped = true;
      turn.abortController.abort();
      turn.resolveQueuedEvent?.(false);
      queue.splice(queuedIndex, 1);
      if (queue.length === 0) this.queued.delete(sessionId);
      let cancelError: unknown;
      try {
        if (turn.prepared) {
          await this.withStopTimeout(
            Promise.allSettled([turn.prepared.catch(() => {})]),
            deadline,
            `Stop timed out waiting for persistence of turn ${messageId}`,
          );
        }
        if (turn.cancelError) throw turn.cancelError;
        const ids = turn.persistedMessageId ? [turn.persistedMessageId] : [];
        await this.withStopTimeout(
          this.cancelPersistedTurns(sessionId, ids),
          deadline,
          `Stop timed out cancelling queued turn ${messageId}`,
        );
      } catch (err) {
        cancelError = err;
      } finally {
        if (wasEffective) {
          this.enqueueQueueEvent(sessionId, () => {
            const remaining = this.effectiveQueuedTurns(sessionId).length;
            this.deps.onQueueCleared?.(sessionId, 1, {
              messageId,
              remaining,
            });
          });
        }
      }
      if (cancelError) throw cancelError;
      return true;
    }

    const active = this.active.get(sessionId);
    if (!active || active.messageId !== messageId) return false;
    if (this.stopping.has(sessionId)) throw new SessionBusyError(sessionId);
    this.stopping.add(sessionId);
    let activeError: unknown;
    let stopFailure: unknown;
    try {
      active.abortController.abort();
      const settled = await this.waitForActiveSettlement(active, deadline);
      this.recordPreStartTimeout(active, settled);
      // A first message can be active while its durable insert is still in
      // flight. Wait for that preparation so a persistence cancellation
      // failure is surfaced to the stop instead of silently succeeding, but
      // never wait forever on a blocked database write.
      if (active.turn.prepared) {
        try {
          await this.withStopTimeout(
            active.turn.prepared.catch(() => {}),
            deadline,
            `Stop timed out waiting for persistence of turn ${active.messageId}`,
          );
        } catch (err) {
          if (!active.turn.executionStarted) active.turn.cancelError ??= err;
        }
      }
      if (this.active.get(sessionId)?.abortController === active.abortController) {
        this.active.delete(sessionId);
      }
      activeError = active.turn.cancelError ?? active.turn.finalStateError;
    } catch (err) {
      stopFailure = err;
    } finally {
      let idleFailure: unknown;
      try {
        await this.runSessionIdleWithTimeout(sessionId, active.messageId, deadline);
      } catch (err) {
        idleFailure = err;
      } finally {
        this.stopping.delete(sessionId);
        this.startNext(sessionId);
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
  async runExclusive<T>(
    sessionId: string,
    fn: (aborted: boolean) => Promise<T>,
  ): Promise<{ aborted: boolean; value: T }> {
    // Synchronously supersede send requests that arrived before this stop.
    // Sends that arrive afterwards are admitted only after the stop settles.
    this.cancelAdmissions(sessionId);
    this.stopSequence += 1;
    this.lastSessionStopSeq.set(sessionId, this.stopSequence);
    const recoveryAtStop = this.recoveryBarrier;
    // A user that just pressed "stop" often immediately presses "regenerate":
    // wait for the in-flight stop to finish instead of failing with 409.
    await this.waitForStopToSettle(sessionId);
    // Two callers can wake up from the wait together; the first one to grab
    // the lock wins and the loser fails fast (it will succeed on retry).
    if (this.stopping.has(sessionId)) throw new SessionBusyError(sessionId);
    this.stopping.add(sessionId);
    // Every bounded wait on this stop path (active settlement, queued
    // persistence/cancellation, crash recovery, idle cleanup) shares one
    // deadline, so a multi-stage stop cannot consume the full grace budget
    // repeatedly.
    const deadline = this.createStopDeadline();

    const activeMessageId = this.active.get(sessionId)?.messageId;
    let stopFailure: unknown;
    let result: { aborted: boolean; value: T } | undefined;
    try {
      const aborted = await this.stopActive(sessionId, deadline);
      const value = await fn(aborted);
      // If startup recovery was still running, wait until it observes this stop
      // and durably cancels any pending queued rows for the session before we
      // report the stop as complete. A blocked recovery DB write must not hold
      // the stop lock forever.
      if (recoveryAtStop) {
        await this.withStopTimeout(
          recoveryAtStop.catch(() => {}),
          deadline,
          `Stop timed out waiting for crash recovery of session ${sessionId}`,
        );
      }
      const recoveryCancelled = this.recoveryStoppedSessions.get(sessionId) ?? 0;
      this.recoveryStoppedSessions.delete(sessionId);
      const recoveryError = this.recoveryStopErrors.get(sessionId);
      this.recoveryStopErrors.delete(sessionId);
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
        await this.runSessionIdleWithTimeout(sessionId, activeMessageId, deadline);
      } catch (err) {
        idleFailure = err;
      } finally {
        this.stopping.delete(sessionId);
      }
      // Preserve the primary stop failure instead of masking it with a
      // secondary idle-cleanup timeout after the shared budget is exhausted.
      if (stopFailure === undefined) stopFailure = idleFailure;
    }
    if (stopFailure) throw stopFailure;
    return result!;
  }

  /**
   * Cancels persisted queued rows. Prefer deletion, fall back to marking them
   * `cancelled` so a stop never silently leaves resurrectable queued rows.
   */
  private async cancelPersistedTurns(sessionId: string, messageIds: string[]): Promise<void> {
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

  private async reportTurnError(sessionId: string, err: unknown): Promise<void> {
    try {
      await this.deps.onTurnError(sessionId, err);
    } catch {
      // Never let error reporting break queue cleanup.
    }
  }

  private async markPersistedTurnFinalState(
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
  private createStopDeadline(): StopDeadline {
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
  private async withStopTimeout<T>(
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

  private async runSessionIdleWithTimeout(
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
  private async waitForActiveSettlement(
    active: ActiveTurn,
    deadline: StopDeadline,
  ): Promise<boolean> {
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
  private recordPreStartTimeout(active: ActiveTurn, settled: boolean): void {
    if (settled || active.turn.executionStarted) return;
    active.turn.cancelError ??= new Error(
      `Stop timed out before turn ${active.messageId} started`,
    );
  }

  private async stopActive(sessionId: string, deadline: StopDeadline): Promise<boolean> {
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

  private async runTurn(turn: QueuedTurn): Promise<void> {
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

      if (turn.persistedMessageId) {
        await this.deps.markTurnState?.(turn.persistedMessageId, "running", {
          startedAt: new Date().toISOString(),
        });
      } else if (turn.appendUserMessageOverride) {
        await turn.appendUserMessageOverride(session);
      } else {
        await this.deps.appendUserMessage(session, turn.input, turn.assistantMessageId);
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
      if (turn.runTurnOverride) {
        await turn.runTurnOverride(session!, turn.assistantMessageId, turn.abortController.signal);
      } else {
        await this.deps.runTurn(
          session!,
          turn.input,
          turn.assistantMessageId,
          turn.abortController.signal,
        );
      }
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
