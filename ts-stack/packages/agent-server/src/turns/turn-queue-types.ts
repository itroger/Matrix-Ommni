import type { Message, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { TurnIntent } from "./intent.ts";

/**
 * Product-message lifecycle stored on Matrix user-message metadata. This is
 * queue/message bookkeeping only — it is not a Mastra Agent run or Workflow
 * execution state machine.
 */
export type DurableTurnState =
  "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface EnqueueDurableResult {
  accepted: boolean;
  deduplicated?: boolean;
  messageId: string;
}

/**
 * Raised when one session reuses an `Idempotency-Key` for a different task
 * type or different request content. A key is permanently bound to the first
 * accepted/in-flight intent so retries never apply an old approval to new work.
 */
export class IdempotencyConflictError extends Error {
  constructor(
    readonly sessionId: string,
    readonly clientRequestId: string,
    readonly existingKind: string,
    readonly incomingKind: string,
    readonly reason: "task_type" | "content",
  ) {
    super(
      reason === "task_type"
        ? `Idempotency-Key "${clientRequestId}" was already used for task type "${existingKind}", cannot reuse it for "${incomingKind}".`
        : `Idempotency-Key "${clientRequestId}" was already used with different request content.`,
    );
    this.name = "IdempotencyConflictError";
  }
}

export interface EnqueueIntentOptions {
  clientRequestId?: string;
  admission?: MessageAdmission;
  /**
   * Runs only for a non-duplicate request after the accepted/in-flight lookup
   * and before durable persistence. OpenCode action routes use this to initiate
   * user approval, so retries never trigger a second approval prompt. The
   * signal is the task's own cancellation signal, aborted when the turn is
   * stopped or removed from the queue, so approval waits end immediately.
   */
  beforeAccept?: (signal: AbortSignal) => void | Promise<void>;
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
  intent: TurnIntent,
  assistantMessageId: string,
  signal: AbortSignal,
) => Promise<void>;

export interface TurnQueueDeps {
  /** Re-loads the session at execution time so deleted sessions are skipped. */
  getSession: (sessionId: string) => Promise<Session | null>;
  /** Persists the user message immediately before the engine turn starts. */
  appendUserMessage: (session: Session, intent: TurnIntent, turnId: string) => Promise<void>;
  /** Runs one engine turn. Must resolve/reject when the turn is finished. */
  runTurn: TurnRunner;
  /**
   * Re-validates persisted intent authorization/workspace constraints before a
   * turn starts executing and before crash recovery re-enqueues it. Throwing
   * rejects the turn without invoking the engine.
   */
  validateTurnIntent?: (session: Session, intent: TurnIntent) => void | Promise<void>;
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
  onTurnStarted?: (sessionId: string, info: { messageId: string; remaining: number }) => void;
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
    intent: TurnIntent,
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
   * for request idempotency across retries and server restarts. `intent` lets
   * the queue verify task type/content before replaying a deduplicated ack.
   */
  findByClientRequestId?: (
    sessionId: string,
    clientRequestId: string,
  ) => Promise<{ turnId: string; messageId: string; intent?: TurnIntent } | null>;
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
    info?: InterruptedTurnInfo,
  ) => Promise<void>;
}

export interface InterruptedTurnInfo {
  reason: string;
  interruptedAt: string;
  /** True when tools/engines may already have changed files or external state. */
  sideEffectsPossible: boolean;
  /** Recovery must never auto-replay a turn that may have side effects. */
  autoResumeBlocked: boolean;
}

export interface PreparedTurn {
  run: boolean;
  persistedMessageId?: string;
}

export interface QueuedTurn {
  sessionId: string;
  intent: TurnIntent;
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
}

export interface PushTurnOptions {
  persistedMessageId?: string;
  enqueuedAtMs?: number;
  prepared?: Promise<PreparedTurn>;
  ready?: boolean;
  deferQueuedEvent?: boolean;
}

export interface ActiveTurn {
  messageId: string;
  abortController: AbortController;
  completion: Promise<void>;
  turn: QueuedTurn;
}

export interface StopDeadline {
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
export function pendingEnqueuedAtMs(msg: Message): number {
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
