import type {
  ApprovalRequest,
  CodeDiffPayload,
  FormRequest,
  InteractionMode,
  OmniSSEEvent,
  Session,
} from "@matrix-agent/shared-types";
import {
  appendPartDelta,
  assistantEntryIndex,
  dedupeDiffs,
  finalizeRunningParts,
  finalizeRunningTools,
  reasoningFromParts,
  toolsFromParts,
  upsertPart,
  type TranscriptEntry,
} from "./omni-transcript.ts";

/**
 * The normalized, framework-agnostic slice of client state that the shared
 * SSE reducer operates on. React (Web) and Solid (CLI) containers each map
 * their own state containers onto this shape and merge the returned patch.
 */
export interface OmniStreamState {
  transcript: TranscriptEntry[];
  sessionDiffs: CodeDiffPayload[];
  pendingApprovals: ApprovalRequest[];
  pendingForms: FormRequest[];
  isRunning: boolean;
  /**
   * Turns accepted (HTTP 202) but still queued behind the active turn. While
   * this is > 0 the session is still busy: `message.completed` of the active
   * turn must not flip `isRunning` off, or the UI drops out of its running
   * state while queued prompts are still waiting to execute.
   */
  pendingTurns: number;
  liveTps: number;
  sessions: Session[];
  activeSession: Session | null;
  mode: InteractionMode;
}

/**
 * Mutable stream-speed bookkeeping shared between the reducer and the
 * client's session-restore logic (`selectSession`). The reducer updates
 * `startMs`/`chars` as deltas arrive; callers seed them from an
 * `activeStream` snapshot after a reconnect.
 */
export interface OmniStreamMetrics {
  /** Epoch ms of the current stream start; 0 when idle. */
  startMs: number;
  chars: number;
}

export interface OmniReduceContext {
  /** Session the client currently has open; used for `session.updated`. */
  currentSessionId: string | null;
  /** Current interaction mode, used when synthesizing entries for missed `message.started`. */
  mode: InteractionMode;
  /** Mutable stream metrics holder (see {@link OmniStreamMetrics}). */
  metrics: OmniStreamMetrics;
  /**
   * Deltas at/before these timestamps are already included in an
   * activeStream snapshot fetched after a reconnect; replayed duplicates
   * are ignored. Keyed by messageId.
   */
  snapshotCutoff: Map<string, number>;
  options?: OmniReduceOptions;
}

/**
 * The Web and CLI stream handlers are ~identical but diverge in a few
 * historical details. Rather than silently unifying them, the divergences
 * are parameterized here so each client keeps its exact prior behavior.
 */
export interface OmniReduceOptions {
  /**
   * Web: when `message.started` replays for an entry that already exists,
   * refresh its mode/engine/modelId. CLI keeps the original entry as-is.
   */
  refreshExistingOnMessageStarted?: boolean;
  /**
   * CLI: a `code.diff` whose messageId is not in the transcript still
   * attaches to the last assistant entry. Web creates a new entry instead.
   */
  attachUnmatchedDiffToLastAssistant?: boolean;
  /**
   * CLI: the `error` event only finalizes the very last transcript entry
   * (no backwards scan) and leaves completion timestamps unset.
   * Web scans backwards for a streaming entry and stamps it.
   */
  errorFinalizesLastEntryOnly?: boolean;
  /** Web: reset liveTps to 0 on the `error` event. CLI leaves it untouched. */
  resetLiveTpsOnError?: boolean;
  /**
   * Reason recorded for tools that never returned a result when a turn
   * completes (`message.completed` with no authoritative parts).
   */
  unreceivedToolResultMessage?: string;
}

/** Web workbench behavior. */
export const webOmniReduceOptions: OmniReduceOptions = {
  refreshExistingOnMessageStarted: true,
  attachUnmatchedDiffToLastAssistant: false,
  errorFinalizesLastEntryOnly: false,
  resetLiveTpsOnError: true,
  unreceivedToolResultMessage: "未收到工具结果（回合已结束或连接中断）",
};

/** CLI TUI behavior. */
export const cliOmniReduceOptions: OmniReduceOptions = {
  refreshExistingOnMessageStarted: false,
  attachUnmatchedDiffToLastAssistant: true,
  errorFinalizesLastEntryOnly: true,
  resetLiveTpsOnError: false,
  unreceivedToolResultMessage: "未收到工具结果（回合已结束）",
};

const ERROR_TOOL_RESULT_MESSAGE = "工具执行未完成（回合异常结束）";

/**
 * Client-facing side effects of an event. The reducer is pure with respect
 * to the state slice; UI notifications (web toast / CLI notice) are the
 * client's job, so they are surfaced as data.
 */
export type OmniStreamEffect =
  | { kind: "approval-requested"; toolName: string }
  | { kind: "form-requested"; title: string }
  | {
      kind: "mode-switched";
      from: InteractionMode;
      to: InteractionMode;
      bridgedMemoryCount: number;
    }
  | { kind: "stream-error"; code: string; message: string };

export interface OmniReduceResult {
  /** Partial patch to merge into the client's {@link OmniStreamState}. */
  state: Partial<OmniStreamState>;
  /** Notifications the client should surface (toast / notice). */
  effects: OmniStreamEffect[];
}

function emptyResult(): OmniReduceResult {
  return { state: {}, effects: [] };
}

/**
 * Pure reducer over the shared client state slice for one SSE event.
 *
 * It never imports React/zustand/Solid: callers build an {@link OmniStreamState}
 * snapshot, pass stream bookkeeping via {@link OmniReduceContext}, and merge
 * the returned patch plus effects into their own state containers.
 *
 * Event scoping (which events apply to which session) intentionally stays in
 * the clients, because the Web and CLI gating rules differ slightly.
 */
export function reduceOmniEvent(
  state: OmniStreamState,
  event: OmniSSEEvent,
  ctx: OmniReduceContext,
): OmniReduceResult {
  const options = ctx.options ?? {};
  const patch: Partial<OmniStreamState> = {};
  const effects: OmniStreamEffect[] = [];

  switch (event.type) {
    case "approval.requested": {
      patch.pendingApprovals = state.pendingApprovals.some(
        (a) => a.id === event.payload.request.id,
      )
        ? state.pendingApprovals
        : [...state.pendingApprovals, event.payload.request];
      effects.push({ kind: "approval-requested", toolName: event.payload.request.toolName });
      break;
    }

    case "approval.resolved": {
      patch.pendingApprovals = state.pendingApprovals.filter(
        (a) => a.id !== event.payload.request.id,
      );
      break;
    }

    case "form.requested": {
      patch.pendingForms = state.pendingForms.some((form) => form.id === event.payload.form.id)
        ? state.pendingForms
        : [...state.pendingForms, event.payload.form];
      effects.push({ kind: "form-requested", title: event.payload.form.title });
      break;
    }

    case "form.resolved": {
      patch.pendingForms = state.pendingForms.filter((form) => form.id !== event.payload.formId);
      break;
    }

    case "session.updated": {
      const updated = event.payload.session;
      if (updated.id === ctx.currentSessionId) {
        patch.activeSession = updated;
        patch.mode = updated.mode;
      }
      patch.sessions = state.sessions.some((s) => s.id === updated.id)
        ? state.sessions.map((s) => (s.id === updated.id ? updated : s))
        : [updated, ...state.sessions];
      break;
    }

    case "mode.switched": {
      const { from, to, bridgedMemoryCount } = event.payload;
      const label = to === "code" ? "Code" : "Chat";
      const entryId = `sys-mode-${event.eventId}`;
      patch.mode = to;
      if (!state.transcript.some((entry) => entry.id === entryId)) {
        patch.transcript = [
          ...state.transcript,
          {
            id: entryId,
            role: "system",
            mode: to,
            content: `Mode switched to ${label} (${bridgedMemoryCount} memories synced)`,
            tools: [],
            parts: [],
            diffs: [],
            streaming: false,
            createdAt: event.timestamp,
          },
        ];
        effects.push({ kind: "mode-switched", from, to, bridgedMemoryCount });
      }
      break;
    }

    case "message.started": {
      ctx.metrics.startMs = Date.now();
      ctx.metrics.chars = 0;
      patch.isRunning = true;
      patch.liveTps = 0;
      const { messageId, engine, modelId } = event.payload;
      const existing = state.transcript.findIndex((entry) => entry.id === messageId);
      if (existing !== -1 && options.refreshExistingOnMessageStarted) {
        patch.transcript = state.transcript.map((entry, index) =>
          index === existing
            ? {
                ...entry,
                mode: engine === "opencode" ? "code" : "chat",
                engine,
                modelId,
                streaming: true,
              }
            : entry,
        );
      } else if (existing === -1) {
        patch.transcript = [
          ...state.transcript,
          {
            id: messageId,
            role: "assistant",
            mode: engine === "opencode" ? "code" : "chat",
            engine,
            modelId,
            content: "",
            reasoning: "",
            tools: [],
            parts: [],
            diffs: [],
            streaming: true,
            createdAt: event.timestamp,
            startedAtMs: ctx.metrics.startMs,
          },
        ];
      }
      // The active turn's user message was persisted just before the engine
      // turn started; its optimistic bubble is no longer pending-only.
      if (patch.transcript === undefined) patch.transcript = state.transcript;
      patch.transcript = patch.transcript.map((entry) =>
        entry.turnMessageId === messageId && entry.pending
          ? { ...entry, pending: false }
          : entry,
      );
      break;
    }

    case "message.part.started":
    case "message.part.updated": {
      const { messageId, part } = event.payload;
      const cutoff = ctx.snapshotCutoff.get(messageId);
      if (cutoff !== undefined && Date.parse(event.timestamp) <= cutoff) {
        return emptyResult();
      }
      patch.isRunning = true;
      const existing = state.transcript.findIndex((entry) => entry.id === messageId);
      if (existing === -1) {
        patch.transcript = [
          ...state.transcript,
          {
            id: messageId,
            role: "assistant",
            mode: ctx.mode,
            content: "",
            reasoning: "",
            tools: [],
            parts: [part],
            diffs: [],
            streaming: true,
            createdAt: event.timestamp,
            startedAtMs: ctx.metrics.startMs || Date.now(),
          },
        ];
      } else {
        patch.transcript = state.transcript.map((entry, index) =>
          index === existing
            ? { ...entry, parts: upsertPart(entry.parts, part), streaming: true }
            : entry,
        );
      }
      break;
    }

    case "message.part.delta": {
      const { messageId, partId, kind, delta } = event.payload;
      const cutoff = ctx.snapshotCutoff.get(messageId);
      if (cutoff !== undefined && Date.parse(event.timestamp) <= cutoff) {
        return emptyResult();
      }
      patch.isRunning = true;
      if (ctx.metrics.startMs === 0) {
        ctx.metrics.startMs = Date.now();
      }
      ctx.metrics.chars += delta.length;
      const elapsed = Math.max(0.15, (Date.now() - ctx.metrics.startMs) / 1000);
      patch.liveTps = Math.round((ctx.metrics.chars / 4 / elapsed) * 10) / 10;
      const existing = state.transcript.findIndex((entry) => entry.id === messageId);
      if (existing === -1) {
        patch.transcript = [
          ...state.transcript,
          {
            id: messageId,
            role: "assistant",
            mode: ctx.mode,
            content: "",
            reasoning: "",
            tools: [],
            parts: [{ kind, partId, text: delta }],
            diffs: [],
            streaming: true,
            createdAt: event.timestamp,
            startedAtMs: ctx.metrics.startMs || Date.now(),
          },
        ];
      } else {
        patch.transcript = state.transcript.map((entry, index) =>
          index === existing
            ? {
                ...entry,
                parts: appendPartDelta(entry.parts, partId, kind, delta),
                streaming: true,
              }
            : entry,
        );
      }
      break;
    }

    case "message.completed": {
      // A queued follow-up may already be waiting: the session is still busy.
      patch.isRunning = state.pendingTurns > 0;
      patch.liveTps = 0;
      const completedAtMs = Date.now();
      const {
        messageId,
        content,
        engine,
        modelId,
        reasoning,
        usage,
        parts: completedParts,
        finish,
        error: completedError,
        interrupted,
      } = event.payload;
      ctx.snapshotCutoff.delete(messageId);
      const authoritativeParts =
        Array.isArray(completedParts) && completedParts.length > 0
          ? completedParts
          : undefined;
      const authoritativeTools = authoritativeParts
        ? toolsFromParts(authoritativeParts)
        : undefined;
      const authoritativeReasoning = authoritativeParts
        ? reasoningFromParts(authoritativeParts)
        : undefined;
      const unreceivedMessage =
        options.unreceivedToolResultMessage ?? webOmniReduceOptions.unreceivedToolResultMessage;
      const existing = state.transcript.findIndex((entry) => entry.id === messageId);
      if (existing === -1) {
        patch.transcript = [
          ...state.transcript,
          {
            id: messageId,
            role: "assistant",
            mode: engine === "opencode" ? "code" : "chat",
            engine,
            modelId,
            content,
            reasoning: reasoning ?? authoritativeReasoning ?? "",
            tools: authoritativeTools ?? [],
            parts: authoritativeParts ?? [],
            diffs: [],
            streaming: false,
            usage,
            ...(completedError ? { error: completedError.message } : {}),
            ...(finish ? { finish } : {}),
            ...(interrupted ? { interrupted: true } : {}),
            createdAt: event.timestamp,
            startedAtMs: ctx.metrics.startMs || completedAtMs,
            completedAtMs,
          },
        ];
      } else {
        patch.transcript = state.transcript.map((item, index) =>
          index === existing
            ? {
                ...item,
                content,
                engine,
                modelId,
                reasoning: reasoning ?? authoritativeReasoning ?? item.reasoning,
                usage,
                streaming: false,
                completedAtMs,
                ...(authoritativeParts
                  ? { parts: authoritativeParts, tools: authoritativeTools ?? [] }
                  : {
                      tools: finalizeRunningTools(item.tools, unreceivedMessage!, completedAtMs),
                      parts: finalizeRunningParts(item.parts, unreceivedMessage!, completedAtMs),
                    }),
                ...(completedError ? { error: completedError.message } : {}),
                ...(finish ? { finish } : {}),
                ...(interrupted ? { interrupted: true } : {}),
              }
            : item,
        );
      }
      break;
    }

    case "turn.queued": {
      const { messageId, content, position } = event.payload;
      patch.pendingTurns = position;
      patch.isRunning = true;
      // The sending client already has an optimistic bubble tagged with the
      // turn id from its 202 response; only other clients need one appended.
      if (!state.transcript.some((entry) => entry.turnMessageId === messageId)) {
        patch.transcript = [
          ...state.transcript,
          {
            id: `queued-${messageId}`,
            role: "user",
            mode: ctx.mode,
            content,
            tools: [],
            parts: [],
            diffs: [],
            streaming: false,
            pending: true,
            turnMessageId: messageId,
            createdAt: event.timestamp,
          },
        ];
      }
      break;
    }

    case "turn.started": {
      const { messageId, remaining } = event.payload;
      patch.pendingTurns = remaining;
      // The queued turn is executing now (its user message was just persisted),
      // so the session stays busy even though the previous turn completed.
      patch.isRunning = true;
      if (state.transcript.some((entry) => entry.turnMessageId === messageId)) {
        patch.transcript = state.transcript.map((entry) =>
          entry.turnMessageId === messageId && entry.pending
            ? { ...entry, pending: false }
            : entry,
        );
      }
      break;
    }

    case "turn.queue.cleared": {
      const { droppedCount } = event.payload;
      patch.pendingTurns = 0;
      // Drop the queued turns' optimistic bubbles from the tail: their user
      // messages were never persisted, so leaving them would strand stale
      // entries that no server snapshot can ever reconcile.
      let toDrop = droppedCount;
      let transcript = state.transcript;
      while (toDrop > 0) {
        const last = transcript[transcript.length - 1];
        if (!last || last.role !== "user" || !last.pending) break;
        transcript = transcript.slice(0, -1);
        toDrop -= 1;
      }
      patch.transcript = transcript;
      break;
    }

    case "code.diff": {
      const diff = event.payload;
      patch.sessionDiffs = dedupeDiffs([diff, ...state.sessionDiffs]);
      const target = assistantEntryIndex(
        state.transcript,
        diff.messageId,
        options.attachUnmatchedDiffToLastAssistant ?? false,
      );
      if (target !== -1) {
        patch.transcript = state.transcript.map((entry, index) =>
          index === target
            ? { ...entry, diffs: dedupeDiffs([diff, ...entry.diffs]) }
            : entry,
        );
      } else {
        patch.transcript = [
          ...state.transcript,
          {
            id: diff.messageId ?? `diff-${crypto.randomUUID()}`,
            role: "assistant",
            mode: "code",
            engine: "opencode",
            content: "",
            tools: [],
            parts: [],
            diffs: [diff],
            streaming: false,
            createdAt: event.timestamp,
          },
        ];
      }
      break;
    }

    case "error": {
      // The queue keeps draining after an engine failure, so queued follow-ups
      // must keep the session in its running state.
      patch.isRunning = state.pendingTurns > 0;
      if (options.resetLiveTpsOnError) patch.liveTps = 0;
      effects.push({ kind: "stream-error", code: event.payload.code, message: event.payload.message });
      const completedAtMs = Date.now();
      if (options.errorFinalizesLastEntryOnly) {
        const last = state.transcript[state.transcript.length - 1];
        if (last && last.role === "assistant" && last.streaming) {
          patch.transcript = [
            ...state.transcript.slice(0, -1),
            {
              ...last,
              streaming: false,
              error: event.payload.message,
              tools: last.tools.map((tool) =>
                tool.status === "running"
                  ? { ...tool, status: "error" as const, result: tool.result ?? ERROR_TOOL_RESULT_MESSAGE }
                  : tool,
              ),
              parts: finalizeRunningParts(last.parts, ERROR_TOOL_RESULT_MESSAGE),
            },
          ];
          break;
        }
      } else {
        let streamingIndex = -1;
        for (let i = state.transcript.length - 1; i >= 0; i--) {
          if (state.transcript[i]?.role === "assistant" && state.transcript[i]?.streaming) {
            streamingIndex = i;
            break;
          }
        }
        if (streamingIndex !== -1) {
          patch.transcript = state.transcript.map((entry, index) =>
            index === streamingIndex
              ? {
                  ...entry,
                  streaming: false,
                  completedAtMs,
                  error: event.payload.message,
                  tools: finalizeRunningTools(entry.tools, ERROR_TOOL_RESULT_MESSAGE, completedAtMs),
                  parts: finalizeRunningParts(entry.parts, ERROR_TOOL_RESULT_MESSAGE, completedAtMs),
                }
              : entry,
          );
          break;
        }
      }
      patch.transcript = [
        ...state.transcript,
        {
          id: `err-${crypto.randomUUID()}`,
          role: "assistant",
          mode: ctx.mode,
          engine: ctx.mode === "code" ? "opencode" : "mastra",
          content: "",
          tools: [],
          parts: [],
          diffs: [],
          streaming: false,
          error: event.payload.message,
          createdAt: event.timestamp,
        },
      ];
      break;
    }

    default:
      break;
  }

  return { state: patch, effects };
}
