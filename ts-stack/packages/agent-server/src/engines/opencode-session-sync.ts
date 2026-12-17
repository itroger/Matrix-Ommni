import type { Session } from "@matrix-agent/shared-types";

// Remote session mutations (title/remove/revert) are owned by
// `opencode-session-lifecycle.ts`; re-exported here for existing importers.
export {
  removeRemoteSession,
  revertRemoteToUserTurnCount,
  syncSessionTitle,
} from "./opencode-session-lifecycle.ts";

export interface SyncableTranscriptMessage {
  role: string;
  mode?: Session["mode"] | null;
  metadata?: Record<string, unknown> | null;
}

export interface TranscriptTruncationSyncPlan {
  shouldSyncMastra: boolean;
  mastraKeepCount: number;
  shouldRevertOpenCode: boolean;
  openCodeKeepUserTurns: number;
}

/**
 * Returns true when a stored Matrix transcript message belongs to Mastra's
 * conversation history (`@mastra/memory`).
 */
export function isMastraOwnedMessage(
  message: SyncableTranscriptMessage,
  sessionMode: Session["mode"],
): boolean {
  const meta = message.metadata;
  if (
    meta?.memoryExcluded === true ||
    meta?.turnMode === "image" ||
    isNativeOpenCodeMessage(message)
  )
    return false;
  return meta?.engine === "mastra" || (message.mode ?? sessionMode) === "chat";
}

/** Native user requests used command/skill markers before engine was recorded. */
export function isNativeOpenCodeMessage(message: SyncableTranscriptMessage): boolean {
  const meta = message.metadata;
  if (meta?.engine === "mastra" || meta?.delegationScope === "task") return false;
  return Boolean(meta?.engine === "opencode" || meta?.opencodeCommand || meta?.opencodeSkill);
}

/**
 * Returns true when a stored Matrix transcript message corresponds to a user
 * turn inside a persistent remote OpenCode session (explicit native HTTP
 * command/skill routes or legacy pre-Mastra Code turns).
 *
 * Ephemeral Mastra delegations (`delegationScope === "task"`) and ordinary
 * Mastra turns (`engine === "mastra"`) never mutate a persistent remote
 * OpenCode session and therefore return false.
 */
export function isPersistentOpenCodeTurn(
  message: SyncableTranscriptMessage,
  sessionMode: Session["mode"],
): boolean {
  if (
    message.role !== "user" ||
    message.metadata?.turnMode === "image" ||
    message.metadata?.engine === "mastra" ||
    message.metadata?.delegationScope === "task"
  )
    return false;
  return (
    isNativeOpenCodeMessage(message) ||
    message.metadata?.delegatedTo === "opencode" ||
    (message.mode ?? sessionMode) === "code"
  );
}

/**
 * Computes the converged Mastra Memory + persistent OpenCode revert sync plan
 * for a Matrix transcript truncation (`keepCount` messages retained).
 */
export function planTranscriptTruncationSync(options: {
  sessionMode: Session["mode"];
  opencodeSessionId?: string | null;
  history: readonly SyncableTranscriptMessage[];
  keepCount: number;
}): TranscriptTruncationSyncPlan {
  const { sessionMode, opencodeSessionId, history, keepCount } = options;
  const kept = history.slice(0, keepCount);
  const removed = history.slice(keepCount);

  // An interrupted image reply can lack turnMode, and a rejected request
  // is already in the transcript when its pre-dispatch error is recorded.
  const excludedTurns = new Set<string>();
  for (const { metadata } of history) {
    if (
      typeof metadata?.turnId === "string" &&
      (metadata.turnMode === "image" || metadata.memoryExcluded === true)
    ) {
      excludedTurns.add(metadata.turnId);
    }
  }
  const inMemory = (m: SyncableTranscriptMessage) =>
    isMastraOwnedMessage(m, sessionMode) &&
    (typeof m.metadata?.turnId !== "string" || !excludedTurns.has(m.metadata.turnId));
  const shouldSyncMastra = removed.some(inMemory);
  const mastraKeepCount = kept.filter(inMemory).length;

  const shouldRevertOpenCode = Boolean(
    opencodeSessionId && removed.some((m) => isPersistentOpenCodeTurn(m, sessionMode)),
  );
  const openCodeKeepUserTurns = kept.filter((m) => isPersistentOpenCodeTurn(m, sessionMode)).length;

  return {
    shouldSyncMastra,
    mastraKeepCount,
    shouldRevertOpenCode,
    openCodeKeepUserTurns,
  };
}
