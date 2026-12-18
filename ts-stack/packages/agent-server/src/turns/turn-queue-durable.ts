import type {
  ClientPlatform,
  Message,
  SendMessageRequest,
  Session,
} from "@matrix-agent/shared-types";
import {
  hydratePersistedTurnIntent,
  messageTurnIntent,
  normalizeTurnIntent,
  openCodeCommandTurnIntent,
  openCodeSkillResumeTurnIntent,
  parsePersistedTurnIntent,
  parseTurnIntent,
  type TurnIntent,
} from "./intent.ts";
import type { TurnQueueState } from "./turn-queue-state.ts";
import {
  type EnqueueDurableResult,
  type EnqueueIntentOptions,
  IdempotencyConflictError,
  type InterruptedTurnInfo,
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
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalJson(entry);
    }
    return out;
  }
  return value;
}

/**
 * Deterministic semantic fingerprint for an idempotent TurnIntent.
 * Transport-only/defaulted message fields are normalized so retries against
 * compactly recovered rows match the original request.
 */
export function turnIntentFingerprint(intent: TurnIntent): string {
  const normalized = normalizeTurnIntent(intent);
  if (normalized.kind === "message") {
    const { clientRequestId: _clientRequestId, ...rest } = normalized;
    return JSON.stringify(canonicalJson(rest));
  }
  return JSON.stringify(canonicalJson(normalized));
}

function assertIdempotencyCompatible(
  existingIntent: TurnIntent | undefined,
  incomingIntent: TurnIntent,
  sessionId: string,
  clientRequestId: string,
): void {
  if (!existingIntent) return;
  if (existingIntent.kind !== incomingIntent.kind) {
    throw new IdempotencyConflictError(
      sessionId,
      clientRequestId,
      existingIntent.kind,
      incomingIntent.kind,
      "task_type",
    );
  }
  if (turnIntentFingerprint(existingIntent) !== turnIntentFingerprint(incomingIntent)) {
    throw new IdempotencyConflictError(
      sessionId,
      clientRequestId,
      existingIntent.kind,
      incomingIntent.kind,
      "content",
    );
  }
}

export async function enqueueDurableTurn(
  state: TurnQueueState,
  session: Session,
  intent: TurnIntent,
  assistantMessageId: string,
  options?: EnqueueIntentOptions,
): Promise<EnqueueDurableResult> {
  const inputRequest = intent.kind === "message" ? intent : undefined;
  const clientRequestId = options?.clientRequestId?.trim() || inputRequest?.clientRequestId?.trim();
  const dedupKey = clientRequestId ? `${session.id}:${clientRequestId}` : null;
  const admission = options?.admission;

  if (dedupKey) {
    const inflight = state.inflightRequests.get(dedupKey);
    if (inflight) {
      assertIdempotencyCompatible(inflight.intent, intent, session.id, clientRequestId!);
      const res = await inflight.promise;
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
        assertIdempotencyCompatible(
          inflightAfterRecovery.intent,
          intent,
          session.id,
          clientRequestId!,
        );
        const res = await inflightAfterRecovery.promise;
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
  const turn = state.pushToQueue(session.id, intent, assistantMessageId, {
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
          assertIdempotencyCompatible(existing.intent, intent, session.id, clientRequestId);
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

      if (options?.beforeAccept) {
        await options.beforeAccept(turn.abortController.signal);
        if (
          admission?.cancelled ||
          turn.dropped ||
          turn.abortController.signal.aborted ||
          state.stopping.has(session.id)
        ) {
          turn.dropped = true;
          state.removeQueuedTurn(session.id, turn);
          settlePrepared({ run: false });
          return { accepted: false, messageId: assistantMessageId };
        }
      }

      let persistedMessageId: string | undefined;
      if (!deps.persistQueuedMessage) {
        throw new Error("persistQueuedMessage is required for durable turn acceptance");
      }
      try {
        const persisted = await deps.persistQueuedMessage(
          session,
          intent,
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
            assertIdempotencyCompatible(existing.intent, intent, session.id, clientRequestId);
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
    const inflight = { promise: work, intent };
    state.inflightRequests.set(dedupKey, inflight);
    try {
      return await work;
    } finally {
      if (state.inflightRequests.get(dedupKey) === inflight) {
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
      // The engine already started this turn and may have modified files or
      // called external tools. Confirm its durable terminal state as
      // `interrupted` and NEVER blindly replay it.
      await markTurnInterrupted(state, msg, turnId, true);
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

      // Defensive guard: a row that claims to be queued but carries evidence
      // of prior execution/file changes must not be replayed either.
      if (hasExecutionSideEffectEvidence(meta)) {
        await markTurnInterrupted(state, msg, turnId, true);
        markedInterrupted += 1;
        continue;
      }

      const recoveredIntent = recoverTurnIntent(msg, meta);

      if (deps.validateTurnIntent) {
        const session = await deps.getSession(msg.sessionId);
        if (session) {
          try {
            await deps.validateTurnIntent(session, recoveredIntent);
          } catch (err) {
            await markRecoveredTurnRejected(state, msg, turnId, err);
            markedInterrupted += 1;
            continue;
          }
        }
      }

      const enqueuedAtMs = pendingEnqueuedAtMs(msg);
      state.lastEnqueuedAtMs = Math.max(state.lastEnqueuedAtMs, enqueuedAtMs);
      state.pushToQueue(msg.sessionId, recoveredIntent, turnId, {
        persistedMessageId: msg.id,
        enqueuedAtMs,
      });
      recoveredQueued += 1;
    }
  }

  return { recoveredQueued, markedInterrupted };
}

async function markRecoveredTurnRejected(
  state: TurnQueueState,
  msg: Message,
  turnId: string,
  err: unknown,
): Promise<void> {
  const rejectedAt = new Date().toISOString();
  const message = err instanceof Error ? err.message : String(err);
  await state.deps.markTurnState?.(msg.id, "failed", {
    rejectedAt,
    rejectionReason: message,
    autoResumeBlocked: true,
    error: { type: "TURN_REJECTED", message },
  });
  await state.deps.recordInterruptedTurn?.(msg.sessionId, msg, turnId, {
    reason: "workspace_approval_invalid",
    interruptedAt: rejectedAt,
    sideEffectsPossible: false,
    autoResumeBlocked: true,
  });
}

async function markTurnInterrupted(
  state: TurnQueueState,
  msg: Message,
  turnId: string,
  sideEffectsPossible: boolean,
): Promise<void> {
  const interruptedAt = new Date().toISOString();
  const info: InterruptedTurnInfo = {
    reason: "server_restart",
    interruptedAt,
    sideEffectsPossible,
    autoResumeBlocked: true,
  };
  await state.deps.markTurnState?.(msg.id, "interrupted", {
    interruptedReason: info.reason,
    interruptedAt,
    sideEffectsPossible,
    autoResumeBlocked: true,
  });
  await state.deps.recordInterruptedTurn?.(msg.sessionId, msg, turnId, info);
}

/**
 * Returns true when persisted metadata proves a turn already started or may
 * have changed files, so crash recovery must interrupt instead of replaying.
 */
export function hasExecutionSideEffectEvidence(meta: Record<string, unknown>): boolean {
  if (meta.executionStarted === true || meta.autoResumeBlocked === true) return true;
  if (typeof meta.startedAt === "string" && meta.startedAt.trim().length > 0) return true;
  if (meta.filesModified === true) return true;
  if (Array.isArray(meta.diffs) && meta.diffs.length > 0) return true;
  if (Array.isArray(meta.fileModifications) && meta.fileModifications.length > 0) return true;
  return false;
}

/**
 * Rebuilds a serializable TurnIntent from a persisted user message. New rows
 * carry `metadata.turnIntent`; legacy rows fall back to their metadata fields.
 */
export function recoverTurnIntent(msg: Message, metadata?: Record<string, unknown>): TurnIntent {
  const meta = metadata ?? ((msg.metadata ?? {}) as Record<string, unknown>);
  const compact = parsePersistedTurnIntent(meta.turnIntent);
  if (compact) {
    return hydratePersistedTurnIntent(compact, {
      content: msg.content,
      platform: msg.platform,
      metadata: meta,
    });
  }
  const stored = parseTurnIntent(meta.turnIntent);
  if (stored) return stored;

  const platform: ClientPlatform = msg.platform ?? "web";
  const legacyModelFields: Pick<SendMessageRequest, "modelTier" | "localModelId" | "cloudModelId"> =
    {
      ...(meta.modelTier === "local" || meta.modelTier === "cloud-fast"
        ? { modelTier: meta.modelTier }
        : {}),
      ...(typeof meta.localModelId === "string" ? { localModelId: meta.localModelId } : {}),
      ...(typeof meta.cloudModelId === "string" ? { cloudModelId: meta.cloudModelId } : {}),
    };
  if (meta.opencodeCommand && typeof meta.opencodeCommand === "object") {
    const command = meta.opencodeCommand as { name?: unknown; text?: unknown };
    if (typeof command.name === "string" && command.name.trim()) {
      return openCodeCommandTurnIntent({
        name: command.name,
        text: typeof command.text === "string" ? command.text : "",
        platform,
        ...legacyModelFields,
        ...(meta.context && typeof meta.context === "object"
          ? { context: meta.context as SendMessageRequest["context"] }
          : {}),
        ...(Array.isArray(meta.attachments)
          ? { attachments: meta.attachments as SendMessageRequest["attachments"] }
          : {}),
      });
    }
  }
  if (meta.opencodeSkill && typeof meta.opencodeSkill === "object") {
    const skill = meta.opencodeSkill as { id?: unknown };
    if (typeof skill.id === "string" && skill.id.trim()) {
      return openCodeSkillResumeTurnIntent(
        {
          id: skill.id,
          resume: true,
          platform,
          ...legacyModelFields,
        },
        typeof meta.approvedWorkspaceRoot === "string" ? meta.approvedWorkspaceRoot : undefined,
      );
    }
  }

  const recoveredInput: SendMessageRequest = {
    content: msg.content,
    platform,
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
    ...(typeof meta.clientRequestId === "string" ? { clientRequestId: meta.clientRequestId } : {}),
  };
  return messageTurnIntent(recoveredInput);
}
