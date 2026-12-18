import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { persistFinalizedTurnSnapshot } from "./finalize-snapshot.ts";
import { TurnNotDispatchedError } from "./intent.ts";

export interface FinalizeErroredTurnDeps {
  bus: SSEEventBus;
  store: MatrixPostgresStore;
}

/**
 * Persists a FAILED engine turn before its live snapshot is discarded.
 *
 * A turn can die mid-flight (tool exception, model channel error, image
 * service timeout). The SSE `error` event only reaches clients that are
 * currently watching the session — it also clears the in-memory
 * `ActiveStreamSnapshot`, and the engine's own persist step never runs. A
 * user who switched sessions (or reloaded) then found the turn had vanished
 * entirely: no placeholder, no error card, just their unanswered question.
 *
 * This finalizer persists even with no partial output — an unanswered turn
 * deserves a visible error row, not silence. Unlike the stopped finalizer it
 * records `metadata.error` and marks the turn non-interrupted; the caller
 * emits the SSE `error` event after this snapshot copy/persist step.
 */
export async function finalizeErroredTurn(
  deps: FinalizeErroredTurnDeps,
  sessionId: string,
  err: unknown,
): Promise<void> {
  // Copy the snapshot synchronously BEFORE the caller emits the SSE `error`
  // event (which clears it).
  const snapshot = deps.bus.getActiveStream(sessionId);
  if (!snapshot) return;
  const message = err instanceof Error ? err.message : String(err);
  try {
    await persistFinalizedTurnSnapshot({
      store: deps.store,
      sessionId,
      snapshot,
      suffix: "errored",
      runningToolReason: "生成失败，未收到工具结果",
      extraMetadata: {
        ...(err instanceof TurnNotDispatchedError ? { memoryExcluded: true } : {}),
        interrupted: false,
        error: { type: "ENGINE_EXECUTION_ERROR", message },
      },
    });
  } catch {
    // Best-effort: the SSE `error` event must still fire even if the DB write
    // fails, so live clients always learn the turn died.
  }
}
