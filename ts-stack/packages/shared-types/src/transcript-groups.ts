import type { ActiveStreamSnapshot, RunPhase, TranscriptPart } from "./generated/contracts.ts";

export type ActivityPart = Extract<TranscriptPart, { kind: "reasoning" | "tool" }>;

export type TranscriptRenderGroup =
  | {
      kind: "text";
      id: string;
      part: Extract<TranscriptPart, { kind: "text" }>;
    }
  | {
      kind: "activity";
      id: string;
      parts: ActivityPart[];
    }
  | {
      kind: "standalone";
      id: string;
      part: Extract<TranscriptPart, { kind: "tool" }>;
    };

export interface GroupTranscriptOptions {
  /**
   * Tool parts for which this returns true are lifted out of activity folds and
   * rendered as their own always-visible block (e.g. todo lists, questions).
   */
  isStandalone?: (part: Extract<TranscriptPart, { kind: "tool" }>) => boolean;
}

/**
 * Groups adjacent reasoning/tool parts into one collapsible activity block while
 * keeping user-facing text outside of it. This mirrors Antigravity's "medium"
 * transcript: `Worked for …` folds execution steps, but conversational answers
 * always stay visible.
 */
export function groupTranscriptForRender(
  parts: TranscriptPart[],
  options: GroupTranscriptOptions = {},
): TranscriptRenderGroup[] {
  const groups: TranscriptRenderGroup[] = [];
  let activity: ActivityPart[] = [];
  let activityId = "";

  const flushActivity = () => {
    if (activity.length === 0) return;
    groups.push({
      kind: "activity",
      id: activityId || activity[0]!.partId,
      parts: activity,
    });
    activity = [];
    activityId = "";
  };

  for (const part of parts) {
    if (part.kind === "text") {
      flushActivity();
      groups.push({ kind: "text", id: part.partId, part });
      continue;
    }

    if (part.kind === "tool" && options.isStandalone?.(part)) {
      flushActivity();
      groups.push({ kind: "standalone", id: part.partId, part });
      continue;
    }

    if (activity.length === 0) activityId = part.partId;
    const last = activity[activity.length - 1];
    if (part.kind === "reasoning" && last?.kind === "reasoning") {
      activity[activity.length - 1] = {
        kind: "reasoning",
        partId: last.partId,
        text: `${last.text}\n\n${part.text}`,
      };
    } else {
      activity.push(part);
    }
  }

  flushActivity();
  return groups;
}

export interface ActivitySummary {
  toolCount: number;
  reasoningCount: number;
  running: boolean;
  hasError: boolean;
  startedAtMs?: number;
  completedAtMs?: number;
}

/** Lightweight summary used by the activity header (duration, counts, status). */
export function summarizeActivity(parts: ActivityPart[]): ActivitySummary {
  let toolCount = 0;
  let reasoningCount = 0;
  let running = false;
  let hasError = false;
  let startedAtMs: number | undefined;
  let completedAtMs: number | undefined;

  for (const part of parts) {
    if (part.kind === "reasoning") {
      reasoningCount += 1;
      continue;
    }

    toolCount += 1;
    if (part.status === "running") running = true;
    if (part.status === "error") hasError = true;

    const started = Date.parse(part.startedAt);
    if (Number.isFinite(started)) {
      startedAtMs = startedAtMs === undefined ? started : Math.min(startedAtMs, started);
    }
    if (part.completedAt) {
      const completed = Date.parse(part.completedAt);
      if (Number.isFinite(completed)) {
        completedAtMs =
          completedAtMs === undefined ? completed : Math.max(completedAtMs, completed);
      }
    }
  }

  return {
    toolCount,
    reasoningCount,
    running,
    hasError,
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
  };
}

// OpenCode and older servers only send parts. Apply the same transitions
// to live entries and reconnect snapshots, preserving explicit phase timers.
export function inferStreamPhase(
  current: Pick<ActiveStreamSnapshot, "phase" | "activeToolCallId">,
  parts: TranscriptPart[],
  incoming: TranscriptPart,
  timestamp: string,
  isUpdate = false,
) {
  if (incoming.kind === "tool") {
    const running =
      incoming.status === "running"
        ? incoming
        : parts.findLast((p) => p.kind === "tool" && p.status === "running");
    if (running?.kind === "tool") {
      if (current.activeToolCallId === running.callId) return {};
      return {
        phase: "tool_running" as const,
        phaseStartedAt: running.startedAt,
        activeToolCallId: running.callId,
        activeToolName: running.toolName,
      };
    }
    if (
      current.phase !== "tool_running" ||
      (current.activeToolCallId && current.activeToolCallId !== incoming.callId)
    )
      return {};
  } else if (!incoming.text || current.phase === "tool_running") return {};
  // Final reasoning snapshots may follow the final text snapshot.
  if (isUpdate && incoming.kind === "reasoning" && current.phase === "answering") return {};
  const phase: RunPhase = incoming.kind === "text" ? "answering" : "thinking";
  if (current.phase === phase) return {};
  return {
    phase,
    phaseStartedAt: timestamp,
    activeToolCallId: undefined,
    activeToolName: undefined,
  };
}
