import type { OpenCodeClient } from "@opencode/client";

/**
 * Mirrors a Matrix truncate/recall/regenerate onto the OpenCode session.
 *
 * `keepUserTurns` is the number of user turns that remain after truncation.
 * The first removed user message is staged+committed via OpenCode's revert
 * API, so the model no longer sees messages the UI has withdrawn.
 *
 * Errors propagate to the caller so it can decide between hard failures and
 * best-effort `{ reverted: false }` results.
 */
export async function revertRemoteToUserTurnCount(
  client: OpenCodeClient,
  sessionID: string,
  keepUserTurns: number,
  restoreFiles: boolean,
): Promise<{ reverted: boolean }> {
  const messages = await client.session.context({ sessionID });
  const userMessages = messages.filter((message) => message.type === "user");
  const keep = Math.max(0, Math.trunc(keepUserTurns));
  const firstRemoved = userMessages[keep];
  if (!firstRemoved) return { reverted: false };

  await client.session.revert.stage({
    sessionID,
    messageID: firstRemoved.id,
    files: restoreFiles,
  });
  await client.session.revert.commit({ sessionID });
  return { reverted: true };
}

/** Best-effort title sync so OpenCode TUI/history matches Matrix. */
export async function syncSessionTitle(
  client: OpenCodeClient,
  opencodeSessionId: string,
  title: string,
): Promise<void> {
  await client.session.update({ sessionID: opencodeSessionId, title });
}

/** Best-effort removal of the matching OpenCode session when Matrix deletes one. */
export async function removeRemoteSession(
  client: OpenCodeClient,
  opencodeSessionId: string,
): Promise<void> {
  await client.session.remove({ sessionID: opencodeSessionId });
}
