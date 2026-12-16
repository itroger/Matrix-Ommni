import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { buildFinalizedSnapshotParts } from "../engines/assistant-parts.ts";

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
          const session = await store.getSession(sessionId);
          if (session) {
            const content = snapshot.content;
            const modelId = snapshot.modelId ?? "unknown";
            const completedAt = new Date().toISOString();
            const parts = buildFinalizedSnapshotParts({
              messageId: snapshot.messageId,
              content,
              reasoning: snapshot.reasoning,
              tools: snapshot.tools,
              suffix: "interrupted",
              runningToolReason: "用户中断或未收到工具结果",
              completedAt,
            });
            await store.appendMessage({
              sessionId,
              role: "assistant",
              mode: snapshot.mode ?? session.mode,
              content,
              metadata: {
                engine: snapshot.engine,
                ...(snapshot.engine === "opencode" ? { executionScope: "persistent" } : {}),
                turnId: snapshot.messageId,
                modelId,
                interrupted: true,
                ...(parts.length ? { parts, partsVersion: 1 } : {}),
                ...(snapshot.diffs.length ? { diffs: snapshot.diffs } : {}),
              },
            });
            bus.emit(sessionId, "message.completed", {
              mode: snapshot.mode ?? session.mode,
              messageId: snapshot.messageId,
              engine: snapshot.engine,
              modelId,
              content,
              interrupted: true,
              ...(parts.length ? { parts } : {}),
              ...(snapshot.reasoning ? { reasoning: snapshot.reasoning } : {}),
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
