import type { OpenCodeClient } from "@opencode/client";
import type { Session } from "@matrix-agent/shared-types";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { removeRemoteSession } from "./opencode-session-sync.ts";

export interface OpenCodeModelSelection {
  providerID: string;
  id: string;
}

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
  model?: OpenCodeModelSelection,
): Promise<string> {
  const created = await client.session.create({
    title: "Matrix task " + crypto.randomUUID(),
    location: { directory: workspacePath },
    model,
  });
  return created.id;
}

/** Best-effort interruption of an active ephemeral OpenCode task session. */
export async function interruptEphemeralTaskSession(
  client: OpenCodeClient,
  remoteId: string,
): Promise<void> {
  await client.session.interrupt({ sessionID: remoteId }).catch(() => {});
}

/** Best-effort deletion of an ephemeral OpenCode task session after completion. */
export async function cleanupEphemeralTaskSession(
  client: OpenCodeClient,
  remoteId: string,
): Promise<void> {
  await removeRemoteSession(client, remoteId).catch(() => {});
}

// ---------------------------------------------------------------------------
// Persistent remote session lifecycle (used by OpenCode native commands/skills)
// ---------------------------------------------------------------------------

/**
 * Ensures a persistent remote OpenCode session exists for native OpenCode
 * operations (`session.command`, `session.skill`), keeps it on the requested
 * workspace, and switches it to the requested model.
 */
export async function ensurePersistentRemoteSession(
  deps: PersistentSessionDeps,
  client: OpenCodeClient,
  session: Session,
  workspacePath: string,
  model?: OpenCodeModelSelection,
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
