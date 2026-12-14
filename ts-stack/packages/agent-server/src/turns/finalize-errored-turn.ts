import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { TurnNotDispatchedError } from "./intent.ts";
import type { SSEEventBus } from "../bus/sse-bus.ts";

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
 * This finalizer mirrors `finalize-stopped-turn.ts`: it copies the live
 * snapshot, coerces still-running tools to `error`, and appends an assistant
 * row carrying `metadata.error` so every host renders a proper 生成失败 card
 * after a reload or session switch. Unlike the stopped finalizer it persists
 * even with no partial output — an unanswered turn deserves a visible error
 * row, not silence.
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
    const session = await deps.store.getSession(sessionId);
    if (!session) return;
    const completedAt = new Date().toISOString();
    const finalizedTools = snapshot.tools.map((tool) =>
      tool.status === "running"
        ? {
            ...tool,
            status: "error" as const,
            result: tool.result ?? "生成失败，未收到工具结果",
            completedAt,
          }
        : tool,
    );
    const parts = [
      ...(snapshot.reasoning
        ? [
            {
              kind: "reasoning" as const,
              partId: `${snapshot.messageId}:errored-reasoning`,
              text: snapshot.reasoning,
            },
          ]
        : []),
      ...finalizedTools.map((tool) => ({
        kind: "tool" as const,
        partId: tool.callId,
        callId: tool.callId,
        toolName: tool.toolName,
        args: tool.args,
        status: tool.status,
        ...(tool.result !== undefined ? { result: tool.result } : {}),
        startedAt: tool.startedAt,
        ...(tool.completedAt ? { completedAt: tool.completedAt } : {}),
      })),
      ...(snapshot.content
        ? [
            {
              kind: "text" as const,
              partId: `${snapshot.messageId}:errored-text`,
              text: snapshot.content,
            },
          ]
        : []),
    ];
    await deps.store.appendMessage({
      sessionId,
      role: "assistant",
      mode: snapshot.mode ?? session.mode,
      content: snapshot.content,
      metadata: {
        engine: snapshot.engine,
        ...(err instanceof TurnNotDispatchedError ? { memoryExcluded: true } : {}),
        ...(snapshot.engine === "opencode" ? { executionScope: "persistent" } : {}),
        turnId: snapshot.messageId,
        modelId: snapshot.modelId ?? "unknown",
        interrupted: false,
        error: { type: "ENGINE_EXECUTION_ERROR", message },
        ...(parts.length ? { parts, partsVersion: 1 } : {}),
        ...(snapshot.diffs.length ? { diffs: snapshot.diffs } : {}),
      },
    });
  } catch {
    // Best-effort: the SSE `error` event must still fire even if the DB write
    // fails, so live clients always learn the turn died.
  }
}
