import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { ActiveStreamSnapshot, Session, TranscriptPart } from "@matrix-agent/shared-types";
import { buildFinalizedSnapshotParts } from "../engines/assistant-parts.ts";

export interface PersistedTurnSnapshot {
  session: Session;
  snapshot: ActiveStreamSnapshot;
  mode: Session["mode"];
  content: string;
  engine: ActiveStreamSnapshot["engine"];
  modelId: string;
  completedAt: string;
  parts: TranscriptPart[];
}

/**
 * Shared snapshot finalization for turns that end outside the engine's normal
 * completion path (engine failure or explicit stop). Both terminal paths share
 * snapshot-to-parts conversion and product message persistence while callers
 * keep their distinct metadata/events (error row vs interrupted completion).
 */
export async function persistFinalizedTurnSnapshot(args: {
  store: MatrixPostgresStore;
  sessionId: string;
  snapshot: ActiveStreamSnapshot;
  suffix: string;
  runningToolReason: string;
  extraMetadata?: Record<string, unknown>;
}): Promise<PersistedTurnSnapshot | null> {
  const { store, sessionId, snapshot } = args;
  const session = await store.getSession(sessionId);
  if (!session) return null;

  const completedAt = new Date().toISOString();
  const content = snapshot.content;
  const mode = snapshot.mode ?? session.mode;
  const modelId = snapshot.modelId ?? "unknown";
  const parts = buildFinalizedSnapshotParts({
    messageId: snapshot.messageId,
    content,
    reasoning: snapshot.reasoning,
    tools: snapshot.tools,
    suffix: args.suffix,
    runningToolReason: args.runningToolReason,
    completedAt,
  });

  await store.appendMessage({
    sessionId,
    role: "assistant",
    mode,
    content,
    metadata: {
      engine: snapshot.engine,
      ...(snapshot.engine === "opencode" ? { executionScope: "persistent" } : {}),
      turnId: snapshot.messageId,
      modelId,
      ...(args.extraMetadata ?? {}),
      ...(parts.length ? { parts, partsVersion: 1 } : {}),
      ...(snapshot.diffs.length ? { diffs: snapshot.diffs } : {}),
    },
  });

  return {
    session,
    snapshot,
    mode,
    content,
    engine: snapshot.engine,
    modelId,
    completedAt,
    parts,
  };
}
