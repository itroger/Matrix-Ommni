import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { normalizeTurnIntent, type TurnIntent } from "./intent.ts";
import {
  enqueueDurableTurn,
  recoverPendingTurns as recoverPendingTurnsImpl,
} from "./turn-queue-durable.ts";
import { TurnQueueState } from "./turn-queue-state.ts";
import { abortSession, cancelSessionTurn, runExclusiveSession } from "./turn-queue-stop.ts";
import type {
  AbortOptions,
  EnqueueDurableResult,
  EnqueueIntentOptions,
  MessageAdmission,
  SessionTurnQueueOptions,
  TurnQueueDeps,
} from "./turn-queue-types.ts";

export {
  intentToMessageRequest,
  isTurnIntent,
  type MessageTurnIntent,
  messageTurnIntent,
  normalizeTurnIntent,
  type OpenCodeCommandTurnIntent,
  type OpenCodeSkillResumeTurnIntent,
  openCodeCommandTurnIntent,
  openCodeSkillResumeTurnIntent,
  parseTurnIntent,
  type TurnIntent,
  type TurnIntentKind,
  turnIntentMode,
} from "./intent.ts";
export {
  type AbortOptions,
  type DurableTurnState,
  type EnqueueDurableResult,
  type EnqueueIntentOptions,
  IdempotencyConflictError,
  type InterruptedTurnInfo,
  type MessageAdmission,
  SessionBusyError,
  type SessionTurnQueueOptions,
  type TurnQueueDeps,
  type TurnRunner,
} from "./turn-queue-types.ts";

/**
 * Per-session FIFO turn queue (Matrix product-layer message coordination).
 *
 * Responsibility boundary:
 * - Owns product message acceptance, durable product-message persistence,
 *   idempotency, per-session FIFO ordering, queued-turn notifications,
 *   cancellation propagation (`AbortSignal`), optimistic UI reconciliation,
 *   crash recovery of accepted product messages, and exclusive maintenance
 *   (`truncate` / `delete`).
 * - Does NOT own Agent execution, tool loops, workflow runs, or Mastra run
 *   state. Mastra `Agent.stream()` / workflows own execution; `runTurn` is an
 *   injected product gateway that merely forwards the product intent and
 *   AbortSignal to the appropriate engine.
 *
 * Implementation is split by concern:
 * - `turn-queue-state.ts`: in-memory product queue state + execution primitives
 * - `turn-queue-durable.ts`: durable product admission, idempotency, crash recovery
 * - `turn-queue-stop.ts`: abort, targeted cancel, exclusive maintenance
 */
export class SessionTurnQueue {
  private readonly state: TurnQueueState;

  constructor(deps: TurnQueueDeps, options?: SessionTurnQueueOptions) {
    this.state = new TurnQueueState(deps, options);
  }

  isStopping(sessionId: string): boolean {
    return this.state.isStopping(sessionId);
  }

  /** Registers a send request synchronously at route entry. */
  beginMessageAdmission(sessionId: string): MessageAdmission {
    return this.state.beginMessageAdmission(sessionId);
  }

  /** Releases a send admission once the request has been accepted/rejected. */
  endMessageAdmission(admission: MessageAdmission): void {
    this.state.endMessageAdmission(admission);
  }

  /**
   * Waits until a concurrent stop (abort/delete/truncate) has finished. Raises
   * `SessionBusyError` only when the stop genuinely never settles, so callers
   * can still surface a 409 for stuck sessions instead of hanging forever.
   */
  waitForStopToSettle(sessionId: string): Promise<void> {
    return this.state.waitForStopToSettle(sessionId);
  }

  hasPendingTurns(sessionId: string): boolean {
    return this.state.hasPendingTurns(sessionId);
  }

  /** Active turn plus effective queued follow-ups for observability/debugging. */
  pendingCount(sessionId: string): number {
    return this.state.pendingCount(sessionId);
  }

  /**
   * Unified durable task acceptance for ordinary messages and OpenCode native
   * tasks (command / skill resume). The task is only accepted after its
   * serializable TurnIntent has been persisted.
   */
  enqueueIntent(
    session: Session,
    intent: TurnIntent,
    assistantMessageId: string,
    options?: EnqueueIntentOptions,
  ): Promise<EnqueueDurableResult> {
    return enqueueDurableTurn(
      this.state,
      session,
      normalizeTurnIntent(intent),
      assistantMessageId,
      options,
    );
  }

  /** Durably accepts a message for execution (see `turn-queue-durable.ts`). */
  enqueueDurable(
    session: Session,
    input: SendMessageRequest | TurnIntent,
    assistantMessageId: string,
    options?: EnqueueIntentOptions,
  ): Promise<EnqueueDurableResult> {
    return this.enqueueIntent(session, normalizeTurnIntent(input), assistantMessageId, options);
  }

  /** Startup crash recovery for durable queued/running turns. */
  recoverPendingTurns(): Promise<{ recoveredQueued: number; markedInterrupted: number }> {
    return recoverPendingTurnsImpl(this.state);
  }

  /**
   * Accepts a message for execution. Returns `false` when the session is being
   * stopped/truncated/deleted, in which case the caller should reject the request.
   */
  enqueue(
    sessionId: string,
    input: SendMessageRequest | TurnIntent,
    assistantMessageId: string,
  ): boolean {
    // Re-check immediately before mutating the queue: callers may have awaited
    // a DB read between their first busy check and this call.
    if (this.state.stopping.has(sessionId)) return false;

    this.state.pushToQueue(sessionId, normalizeTurnIntent(input), assistantMessageId);
    return true;
  }

  /** Snapshot of turns accepted but not yet executing, for session restore. */
  queuedSnapshot(sessionId: string): Array<{
    messageId: string;
    content: string;
    platform: SendMessageRequest["platform"];
    enqueuedAt: string;
  }> {
    return this.state.effectiveQueuedTurns(sessionId).map((turn) => ({
      messageId: turn.assistantMessageId,
      content: turn.intent.content,
      platform: turn.intent.platform,
      enqueuedAt: new Date(turn.enqueuedAtMs).toISOString(),
    }));
  }

  /** Stops the active turn (if any) and drops all queued follow-ups. */
  abort(sessionId: string, target?: string | AbortOptions): Promise<boolean> {
    return abortSession(this.state, sessionId, target);
  }

  /** Conditional cancellation of one specific turn. */
  cancelTurn(sessionId: string, messageId: string): Promise<boolean> {
    return cancelSessionTurn(this.state, sessionId, messageId);
  }

  /**
   * Serializes a destructive session operation with engine turns:
   * stop + drop queue -> block new enqueues -> run `fn` -> unblock.
   */
  runExclusive<T>(
    sessionId: string,
    fn: (aborted: boolean) => Promise<T>,
  ): Promise<{ aborted: boolean; value: T }> {
    return runExclusiveSession(this.state, sessionId, fn);
  }
}
