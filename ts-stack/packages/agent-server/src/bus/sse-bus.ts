import { inferStreamPhase } from "@matrix-agent/shared-types";
import { pushBounded } from "@matrix-agent/core-infra";
import type {
  ActiveStreamSnapshot,
  ActiveStreamToolSnapshot,
  OmniSSEEvent,
  TranscriptPart,
} from "@matrix-agent/shared-types";

export type { ActiveStreamSnapshot, ActiveStreamToolSnapshot };

export type SSEListener = (event: OmniSSEEvent) => void;

/**
 * Event ids are `${instanceId}-${Date.now()}-${sequence}` (legacy format:
 * `${Date.now()}-${sequence}`). Heartbeats consume sequence numbers without
 * being stored in the replay history, so resuming from a heartbeat id must
 * fall back to sequence comparison when the instance matches.
 */
function parseEventId(eventId: string): { instanceId: string | null; sequence: number } | null {
  const lastDash = eventId.lastIndexOf("-");
  if (lastDash === -1) return null;
  const sequence = Number(eventId.slice(lastDash + 1));
  if (!Number.isSafeInteger(sequence) || sequence < 0) return null;

  const prefix = eventId.slice(0, lastDash);
  const firstDash = prefix.indexOf("-");
  if (firstDash === -1) {
    // Legacy format: `${timestamp}-${sequence}`
    return { instanceId: null, sequence };
  }
  const instanceId = prefix.slice(0, firstDash);
  return { instanceId: instanceId || null, sequence };
}

export type SSEResyncReason = "server_restarted" | "replay_window_expired";

export interface SSESubscribeResult {
  unsubscribe: () => void;
  replayedCount: number;
  resyncRequired: boolean;
  resyncReason?: SSEResyncReason;
}

export interface SSEEventBusOptions {
  maxHistory?: number;
  maxActiveStreams?: number;
  activeStreamTtlMs?: number;
  maxSubscribers?: number;
  maxPartsPerStream?: number;
  maxDiffsPerStream?: number;
  instanceId?: string;
}

// ActiveStreamToolSnapshot / ActiveStreamSnapshot come from the generated
// contract (contracts/schemas/server.schema.json) so the wire shape cannot
// drift from what clients decode.

interface Subscriber {
  id: string;
  sessionId: string | null; // null = global cross-session subscriber (macOS/iOS notifications)
  listener: SSEListener;
}

/**
 * Global SSE Event Bus for Matrix Agent.
 * Fans out streaming tokens, code diffs, and approval requests to all connected devices
 * (CLI, Web, macOS, iPhone), keeps a bounded ring buffer for `Last-Event-ID` replay,
 * and tracks live in-flight streaming snapshots so switching sessions or refreshing mid-turn
 * resumes seamlessly without losing already-streamed tokens.
 */
export class SSEEventBus {
  private readonly subscribers = new Map<string, Subscriber>();
  private readonly history: OmniSSEEvent[] = [];
  private readonly activeStreams = new Map<string, ActiveStreamSnapshot>();
  private readonly maxHistory: number;
  private readonly maxActiveStreams: number;
  private readonly activeStreamTtlMs: number;
  private readonly maxSubscribers: number;
  private readonly maxPartsPerStream: number;
  private readonly maxDiffsPerStream: number;
  private readonly instanceId: string;
  private sequence = 0;

  constructor(maxHistoryOrOptions: number | SSEEventBusOptions = 500) {
    const opts: SSEEventBusOptions =
      typeof maxHistoryOrOptions === "number"
        ? { maxHistory: maxHistoryOrOptions }
        : maxHistoryOrOptions;
    this.maxHistory = Math.max(1, opts.maxHistory ?? 500);
    this.maxActiveStreams = Math.max(1, opts.maxActiveStreams ?? 100);
    this.activeStreamTtlMs = Math.max(1_000, opts.activeStreamTtlMs ?? 30 * 60 * 1_000);
    this.maxSubscribers = Math.max(1, opts.maxSubscribers ?? 500);
    this.maxPartsPerStream = Math.max(10, opts.maxPartsPerStream ?? 500);
    this.maxDiffsPerStream = Math.max(10, opts.maxDiffsPerStream ?? 200);
    this.instanceId = opts.instanceId ?? crypto.randomUUID().slice(0, 8);
  }

  getInstanceId(): string {
    return this.instanceId;
  }

  /** Removes stale active stream snapshots that exceeded TTL or capacity. */
  pruneStaleStreams(nowMs = Date.now()): number {
    let removed = 0;
    for (const [sid, snap] of this.activeStreams) {
      const updatedMs = Date.parse(snap.updatedAt);
      if (Number.isFinite(updatedMs) && nowMs - updatedMs > this.activeStreamTtlMs) {
        this.activeStreams.delete(sid);
        removed += 1;
      }
    }
    while (this.activeStreams.size > this.maxActiveStreams) {
      const oldestKey = this.activeStreams.keys().next().value;
      if (!oldestKey) break;
      this.activeStreams.delete(oldestKey);
      removed += 1;
    }
    return removed;
  }

  getActiveStream(sessionId: string): ActiveStreamSnapshot | null {
    const snap = this.activeStreams.get(sessionId);
    if (!snap) return null;
    const parts = snap.parts.map((part) => ({ ...part }));
    const text = parts
      .filter((part) => part.kind === "text")
      .map((part) => (part.kind === "text" ? part.text : ""))
      .join("");
    const reasoning = parts
      .filter((part) => part.kind === "reasoning")
      .map((part) => (part.kind === "reasoning" ? part.text : ""))
      .join("\n\n");
    const tools: ActiveStreamToolSnapshot[] = parts
      .filter((part): part is Extract<TranscriptPart, { kind: "tool" }> => part.kind === "tool")
      .map((part) => ({
        callId: part.callId,
        mode: snap.mode,
        engine: snap.engine,
        toolName: part.toolName,
        args: part.args,
        status: part.status,
        ...(part.result !== undefined ? { result: part.result } : {}),
        startedAt: part.startedAt,
        ...(part.completedAt ? { completedAt: part.completedAt } : {}),
      }));
    return {
      ...snap,
      content: text,
      reasoning,
      tools,
      parts,
      diffs: [...snap.diffs],
    };
  }

  /**
   * Drops the live snapshot for a session. When `messageId` is supplied, only
   * a snapshot belonging to that turn is removed: a delayed cleanup for an old
   * turn that timed out must never delete a newer turn's snapshot.
   */
  clearActiveStream(sessionId: string, messageId?: string): void {
    if (messageId !== undefined) {
      const snap = this.activeStreams.get(sessionId);
      if (!snap || snap.messageId !== messageId) return;
    }
    this.activeStreams.delete(sessionId);
  }

  private updateActiveStream(event: OmniSSEEvent): void {
    const { sessionId } = event;
    switch (event.type) {
      case "message.started": {
        this.pruneStaleStreams();
        this.activeStreams.set(sessionId, {
          sessionId,
          messageId: event.payload.messageId,
          mode: event.payload.mode,
          engine: event.payload.engine,
          modelId: event.payload.modelId,
          content: "",
          reasoning: "",
          tools: [],
          parts: [],
          diffs: [],
          phase: "thinking",
          phaseStartedAt: event.timestamp,
          startedAt: event.timestamp,
          updatedAt: event.timestamp,
        });
        break;
      }
      case "message.status": {
        const snap = this.activeStreams.get(sessionId);
        if (!snap || event.payload.messageId !== snap.messageId) break;
        snap.phase = event.payload.phase;
        snap.phaseStartedAt = event.payload.startedAt;
        if (event.payload.phase === "tool_running") {
          if (event.payload.toolCallId) snap.activeToolCallId = event.payload.toolCallId;
          else delete snap.activeToolCallId;
          if (event.payload.toolName) snap.activeToolName = event.payload.toolName;
          else delete snap.activeToolName;
        } else {
          delete snap.activeToolCallId;
          delete snap.activeToolName;
        }
        snap.updatedAt = event.timestamp;
        break;
      }
      case "message.part.started":
      case "message.part.updated": {
        const snap = this.activeStreams.get(sessionId);
        // Identity guard: after the queue's abort grace expires, a superseded
        // turn may still emit late events for the same session. Those must
        // not touch the newer turn's stream state.
        if (!snap || event.payload.messageId !== snap.messageId) break;
        const incoming = event.payload.part;
        const index = snap.parts.findIndex((part) => part.partId === incoming.partId);
        if (index === -1) {
          pushBounded(snap.parts, incoming, this.maxPartsPerStream);
        } else {
          snap.parts[index] = incoming;
        }
        Object.assign(
          snap,
          inferStreamPhase(
            snap,
            snap.parts,
            incoming,
            event.timestamp,
            event.type === "message.part.updated",
          ),
        );
        snap.updatedAt = event.timestamp;
        break;
      }
      case "message.part.delta": {
        const snap = this.activeStreams.get(sessionId);
        if (!snap || event.payload.messageId !== snap.messageId) break;
        const part = snap.parts.find((item) => item.partId === event.payload.partId);
        if (part && (part.kind === "text" || part.kind === "reasoning")) {
          part.text += event.payload.delta;
        } else if (!part) {
          pushBounded(
            snap.parts,
            {
              kind: event.payload.kind,
              partId: event.payload.partId,
              text: event.payload.delta,
            },
            this.maxPartsPerStream,
          );
        }
        Object.assign(
          snap,
          inferStreamPhase(
            snap,
            snap.parts,
            { kind: event.payload.kind, partId: event.payload.partId, text: event.payload.delta },
            event.timestamp,
          ),
        );
        snap.updatedAt = event.timestamp;
        break;
      }
      case "code.diff": {
        const snap = this.activeStreams.get(sessionId);
        if (!snap || event.payload.messageId !== snap.messageId) break;
        snap.diffs = [
          event.payload,
          ...snap.diffs.filter((d) => d.filePath !== event.payload.filePath),
        ].slice(0, this.maxDiffsPerStream);
        snap.updatedAt = event.timestamp;
        break;
      }
      case "message.completed": {
        // A late `message.completed` from a superseded turn must not clear
        // the newer turn's live snapshot. (`error` payloads carry no
        // messageId, so they still clear unconditionally.)
        const snap = this.activeStreams.get(sessionId);
        if (snap && event.payload.messageId !== snap.messageId) break;
        this.activeStreams.delete(sessionId);
        break;
      }
      case "error": {
        this.activeStreams.delete(sessionId);
        break;
      }
      default:
        break;
    }
  }

  nextEventId(): string {
    this.sequence += 1;
    return `${this.instanceId}-${Date.now()}-${this.sequence}`;
  }

  emit<T extends OmniSSEEvent["type"]>(
    sessionId: string,
    type: T,
    payload: Extract<OmniSSEEvent, { type: T }>["payload"],
  ): OmniSSEEvent {
    const event = {
      eventId: this.nextEventId(),
      sessionId,
      timestamp: new Date().toISOString(),
      type,
      payload,
    } as OmniSSEEvent;

    this.updateActiveStream(event);

    pushBounded(this.history, event, this.maxHistory);

    const deadSubscribers: string[] = [];
    for (const sub of this.subscribers.values()) {
      if (sub.sessionId === null || sub.sessionId === sessionId) {
        try {
          sub.listener(event);
        } catch {
          // Listener failed synchronously; evict dead subscriber immediately.
          deadSubscribers.push(sub.id);
        }
      }
    }
    for (const deadId of deadSubscribers) {
      this.subscribers.delete(deadId);
    }

    return event;
  }

  subscribeWithReplay(
    sessionId: string | null,
    listener: SSEListener,
    lastEventId?: string | null,
  ): SSESubscribeResult {
    // Evict oldest subscriber if we exceed the safety cap so leaked sockets
    // cannot grow memory without bound.
    while (this.subscribers.size >= this.maxSubscribers) {
      const oldestId = this.subscribers.keys().next().value;
      if (!oldestId) break;
      this.subscribers.delete(oldestId);
    }

    const id = crypto.randomUUID();
    this.subscribers.set(id, { id, sessionId, listener });

    let replayedCount = 0;
    let resyncRequired = false;
    let resyncReason: SSEResyncReason | undefined;

    if (lastEventId) {
      const parsedLast = parseEventId(lastEventId);
      if (parsedLast?.instanceId && parsedLast.instanceId !== this.instanceId) {
        // Server restarted with a new instanceId: replay buffer belongs to a
        // fresh process, so instruct the client to reload persisted state.
        resyncRequired = true;
        resyncReason = "server_restarted";
      } else {
        const idx = this.history.findIndex((evt) => evt.eventId === lastEventId);
        let missed: OmniSSEEvent[] = [];

        if (idx !== -1) {
          missed = this.history.slice(idx + 1);
        } else if (parsedLast !== null) {
          const oldestBuffered = this.history[0];
          const oldestSeq = oldestBuffered ? parseEventId(oldestBuffered.eventId)?.sequence : null;
          // If the client's sequence is strictly older than the oldest event in
          // the ring buffer (more than 1 behind), at least one event was evicted.
          if (
            oldestSeq !== null &&
            oldestSeq !== undefined &&
            parsedLast.sequence < oldestSeq - 1 &&
            this.history.length >= this.maxHistory
          ) {
            resyncRequired = true;
            resyncReason = "replay_window_expired";
          } else if (parsedLast.sequence > this.sequence) {
            // Sequence from a previous process with legacy id format
            resyncRequired = true;
            resyncReason = "server_restarted";
          } else {
            missed = this.history.filter((evt) => {
              const parsedEvt = parseEventId(evt.eventId);
              return parsedEvt !== null && parsedEvt.sequence > parsedLast.sequence;
            });
          }
        }

        for (const evt of missed) {
          if (sessionId === null || evt.sessionId === sessionId) {
            try {
              listener(evt);
              replayedCount += 1;
            } catch {
              this.subscribers.delete(id);
              break;
            }
          }
        }
      }
    }

    return {
      unsubscribe: () => {
        this.subscribers.delete(id);
      },
      replayedCount,
      resyncRequired,
      ...(resyncReason ? { resyncReason } : {}),
    };
  }

  subscribe(
    sessionId: string | null,
    listener: SSEListener,
    lastEventId?: string | null,
  ): () => void {
    return this.subscribeWithReplay(sessionId, listener, lastEventId).unsubscribe;
  }

  activeConnectionCount(): number {
    return this.subscribers.size;
  }
}
