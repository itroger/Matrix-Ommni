import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { persistFinalizedTurnSnapshot } from "./finalize-snapshot.ts";

export interface FinalizeStoppedTurnDeps {
  bus: SSEEventBus;
  store: MatrixPostgresStore;
  discardPartialOnStop: Set<string>;
}

/**
 * Called by `SessionTurnQueue` whenever a running turn is stopped (abort,
 * delete, truncate). DeepSeek turns can run for minutes while reasoning and
 * calling tools; without this, aborting left the UI with an unanswered
 * question and other devices stuck on a stream that never settled.
 */
export function createStoppedTurnFinalizer(
  deps: FinalizeStoppedTurnDeps,
): (sessionId: string, messageId?: string) => Promise<void> {
  const { bus, store, discardPartialOnStop } = deps;

  return async (sessionId: string, messageId?: string): Promise<void> => {
    const snapshot = bus.getActiveStream(sessionId);
    // Identity guard for delayed cleanup: once a stop callback times out the
    // queue may start a newer turn B before this callback resumes. Only touch
    // the snapshot of the turn being stopped and only clear that same turn's
    // snapshot in finally, never B's.
    const guardMessageId = messageId ?? snapshot?.messageId;
    const snapshotMatches =
      snapshot !== null && (messageId === undefined || snapshot.messageId === messageId);
    try {
      if (snapshot && snapshotMatches && !discardPartialOnStop.has(sessionId)) {
        const hasPartial =
          snapshot.content.trim().length > 0 ||
          snapshot.reasoning.trim().length > 0 ||
          snapshot.tools.length > 0;
        if (hasPartial) {
          const persisted = await persistFinalizedTurnSnapshot({
            store,
            sessionId,
            snapshot,
            suffix: "interrupted",
            runningToolReason: "用户中断或未收到工具结果",
            extraMetadata: { interrupted: true },
          });
          if (persisted) {
            bus.emit(sessionId, "message.completed", {
              mode: persisted.mode,
              messageId: persisted.snapshot.messageId,
              engine: persisted.engine,
              modelId: persisted.modelId,
              content: persisted.content,
              interrupted: true,
              ...(persisted.parts.length ? { parts: persisted.parts } : {}),
              ...(persisted.snapshot.reasoning ? { reasoning: persisted.snapshot.reasoning } : {}),
            });
          }
        }
      }
    } catch {
      // Best-effort: abort/delete must still release the session if the DB is
      // unavailable or the session vanished mid-flight.
    } finally {
      bus.clearActiveStream(sessionId, guardMessageId);
    }
  };
}
