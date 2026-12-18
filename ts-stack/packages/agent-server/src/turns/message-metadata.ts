import type { TurnIntent } from "./intent.ts";
import { serializePersistedTurnIntent } from "./intent.ts";

/**
 * Builds the canonical persisted `messages.metadata` for a user turn.
 *
 * Data is stored exactly once:
 * - `content` and `platform` live in the message columns.
 * - `modelTier` / `localModelId` / `cloudModelId` / `context` / `attachments` /
 *   `turnMode` / `clientRequestId` live at the top level of metadata (also used
 *   by existing clients for user attachment display and legacy recovery).
 * - `turnIntent` is the compact task descriptor from
 *   `serializePersistedTurnIntent()` (task kind, command/skill specifics, and
 *   approved workspace), with no duplicated content/context/attachments/model
 *   config.
 */
export function buildUserMessageMetadata(
  intent: TurnIntent,
  turnId: string,
  turnState: "queued" | "running",
  options?: { enqueuedAt?: string; clientRequestId?: string },
): Record<string, unknown> {
  const clientRequestId =
    options?.clientRequestId ?? (intent.kind === "message" ? intent.clientRequestId : undefined);
  const base = {
    turnId,
    turnState,
    ...(options?.enqueuedAt ? { enqueuedAt: options.enqueuedAt } : {}),
    ...(clientRequestId ? { clientRequestId } : {}),
    ...(intent.kind === "message" ? { turnMode: intent.turnMode ?? "chat" } : {}),
    ...(intent.modelTier ? { modelTier: intent.modelTier } : {}),
    ...(intent.localModelId ? { localModelId: intent.localModelId } : {}),
    ...(intent.cloudModelId ? { cloudModelId: intent.cloudModelId } : {}),
    ...(intent.context ? { context: intent.context } : {}),
    ...(intent.attachments !== undefined ? { attachments: intent.attachments } : {}),
    turnIntent: serializePersistedTurnIntent(intent),
  };

  if (intent.kind === "message") {
    return { engine: "mastra", ...base };
  }
  return { engine: "opencode", ...base, executionScope: "persistent" };
}
