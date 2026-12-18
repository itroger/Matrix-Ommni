import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ModelRef, OpenCodeClient } from "../client/sdk.ts";

export interface EnsuredSessionCache {
  get(remoteId: string): { workspacePath: string; modelKey?: string } | undefined;
  set(remoteId: string, state: { workspacePath: string; modelKey?: string }): void;
}

export interface PersistentSessionDeps {
  store: Pick<MatrixPostgresStore, "updateOpenCodeSessionId">;
  ensuredSessions: EnsuredSessionCache;
}

/**
 * Explicit boundary between ephemeral task sessions and persistent remote
 * OpenCode sessions:
 * - Mastra tool invocations (`delegate_opencode`, `opencode_command`,
 *   `opencode_skill`) always run in isolated ephemeral sessions that are
 *   cleaned up immediately and never create `session.opencodeSessionId`.
 * - Persistent remote sessions are retained strictly for explicit HTTP native
 *   OpenCode routes (`POST /sessions/:id/command`, `POST /sessions/:id/skill`)
 *   that support stateful client-driven command/skill activation.
 */
export const OPENCODE_SESSION_LIFECYCLE_POLICY = {
  ephemeralToolEntries: ["delegate_opencode", "opencode_command", "opencode_skill"] as const,
  persistentHttpRoutes: ["POST /sessions/:id/command", "POST /sessions/:id/skill"] as const,
} as const;

// ---------------------------------------------------------------------------
// Ephemeral task session lifecycle (used by CodingExecutor delegations)
// ---------------------------------------------------------------------------

/**
 * Creates a brand-new, isolated OpenCode session for a single delegated task.
 * Never reads or mutates `session.opencodeSessionId`, `store`, or the
 * persistent `ensuredSessions` cache.
 */
export async function createEphemeralTaskSession(
  client: OpenCodeClient,
  workspacePath: string,
  model?: ModelRef,
): Promise<string> {
  const created = await client.session.create({
    title: "Matrix task " + crypto.randomUUID(),
    location: { directory: workspacePath },
    model,
  });
  return created.id;
}

// ---------------------------------------------------------------------------
// Remote session state synchronization (all mutations live in this module)
// ---------------------------------------------------------------------------

/** Best-effort removal of the matching OpenCode session when Matrix deletes one. */
export async function removeRemoteSession(
  client: OpenCodeClient,
  opencodeSessionId: string,
): Promise<void> {
  await client.session.remove(
    { sessionID: opencodeSessionId },
    { signal: AbortSignal.timeout(5000) },
  );
}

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
export async function updateRemoteSessionTitle(
  client: OpenCodeClient,
  opencodeSessionId: string,
  title: string,
): Promise<void> {
  await client.session.update({ sessionID: opencodeSessionId, title });
}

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

// ---------------------------------------------------------------------------
// Persistent remote session lifecycle (used by OpenCode native commands/skills)
// ---------------------------------------------------------------------------

/**
 * Ensures a persistent remote OpenCode session exists for native OpenCode
 * operations (`session.command`, `session.skill`), keeps it on the requested
 * workspace, and switches it to the requested model.
 */
export async function activatePersistentRemoteSkill(
  deps: PersistentSessionDeps,
  client: OpenCodeClient,
  session: Session,
  workspacePath: string,
  model: ModelRef | undefined,
  skillId: string,
): Promise<string> {
  const opencodeSessionId = await ensurePersistentRemoteSession(
    deps,
    client,
    session,
    workspacePath,
    model,
  );
  await client.experimental.session.skill({
    sessionID: opencodeSessionId,
    id: skillId,
    resume: false,
  });
  return opencodeSessionId;
}

export async function ensurePersistentRemoteSession(
  deps: PersistentSessionDeps,
  client: OpenCodeClient,
  session: Session,
  workspacePath: string,
  model?: ModelRef,
): Promise<string> {
  const modelKey = model ? `${model.providerID}/${model.id}` : undefined;
  let remoteId =
    session.opencodeSessionId && session.opencodeSessionId.startsWith("ses")
      ? session.opencodeSessionId
      : null;

  const cached = remoteId ? deps.ensuredSessions.get(remoteId) : undefined;

  if (!remoteId || !cached) {
    let exists = false;
    if (remoteId) {
      try {
        await client.session.get({ sessionID: remoteId });
        exists = true;
      } catch {
        exists = false;
      }
    }

    if (!exists) {
      const created = await client.session.create({
        title: session.title,
        location: { directory: workspacePath },
        model: model ?? undefined,
      });
      remoteId = created.id;
      await deps.store.updateOpenCodeSessionId(session.id, remoteId);
    }

    // A rehydrated remote session (e.g. after restart) must still switch to the
    // requested model, so only trust `modelKey` for newly created sessions.
    deps.ensuredSessions.set(remoteId!, {
      workspacePath,
      modelKey: exists ? undefined : modelKey,
    });
  } else if (cached.workspacePath !== workspacePath) {
    await client.session
      .move({
        sessionID: remoteId,
        directory: workspacePath,
      })
      .catch(() => {});
    cached.workspacePath = workspacePath;
  }

  if (model && cached?.modelKey !== modelKey) {
    try {
      await client.session.switchModel({
        sessionID: remoteId!,
        model,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to switch OpenCode session ${remoteId} to ${model.providerID}/${model.id}: ${detail}`,
      );
    }
    const state = deps.ensuredSessions.get(remoteId!);
    if (state) state.modelKey = modelKey;
  }

  return remoteId!;
}
