import type {
  CodeDiffPayload,
  EngineKind,
  OmniSSEEvent,
  TranscriptPart,
} from "@matrix-agent/shared-types";

export type SSEListener = (event: OmniSSEEvent) => void;

/**
 * Event ids are `${Date.now()}-${sequence}`. Heartbeats consume sequence
 * numbers without being stored in the replay history, so resuming from a
 * heartbeat id (or any evicted id) must fall back to "every buffered event
 * newer than that sequence" instead of giving up on replay.
 */
function eventSequence(eventId: string): number | null {
  const separator = eventId.lastIndexOf("-");
  if (separator === -1) return null;
  const sequence = Number(eventId.slice(separator + 1));
  return Number.isSafeInteger(sequence) ? sequence : null;
}

export interface ActiveStreamToolSnapshot {
  callId: string;
  engine: EngineKind;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "success" | "error";
  result?: unknown;
  startedAt: string;
  completedAt?: string;
}

export interface ActiveStreamSnapshot {
  sessionId: string;
  messageId: string;
  engine: EngineKind;
  modelId?: string;
  content: string;
  reasoning: string;
  tools: ActiveStreamToolSnapshot[];
  /** Live ordered parts built from `message.part.*` events. */
  parts: TranscriptPart[];
  diffs: CodeDiffPayload[];
  startedAt: string;
  updatedAt: string;
}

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
  private sequence = 0;

  constructor(maxHistory = 500) {
    this.maxHistory = maxHistory;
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
      .filter(
        (part): part is Extract<TranscriptPart, { kind: "tool" }> => part.kind === "tool",
      )
      .map((part) => ({
        callId: part.callId,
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

  clearActiveStream(sessionId: string): void {
    this.activeStreams.delete(sessionId);
  }

  private updateActiveStream(event: OmniSSEEvent): void {
    const { sessionId } = event;
    switch (event.type) {
      case "message.started": {
        this.activeStreams.set(sessionId, {
          sessionId,
          messageId: event.payload.messageId,
          engine: event.payload.engine,
          modelId: event.payload.modelId,
          content: "",
          reasoning: "",
          tools: [],
          parts: [],
          diffs: [],
          startedAt: event.timestamp,
          updatedAt: event.timestamp,
        });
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
          snap.parts.push(incoming);
        } else {
          snap.parts[index] = incoming;
        }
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
          snap.parts.push({
            kind: event.payload.kind,
            partId: event.payload.partId,
            text: event.payload.delta,
          });
        }
        snap.updatedAt = event.timestamp;
        break;
      }
      case "code.diff": {
        const snap = this.activeStreams.get(sessionId);
        if (!snap) break;
        // `code.diff` payloads may omit `messageId`; only reject clearly
        // foreign ones so legacy emitters keep working.
        if (event.payload.messageId && event.payload.messageId !== snap.messageId) break;
        snap.diffs = [
          event.payload,
          ...snap.diffs.filter((d) => d.filePath !== event.payload.filePath),
        ];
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
    return `${Date.now()}-${this.sequence}`;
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

    this.history.push(event);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }

    for (const sub of this.subscribers.values()) {
      if (sub.sessionId === null || sub.sessionId === sessionId) {
        try {
          sub.listener(event);
        } catch {
          // Subscriber stream closed; cleanup happens on abort
        }
      }
    }

    return event;
  }

  subscribe(
    sessionId: string | null,
    listener: SSEListener,
    lastEventId?: string | null,
  ): () => void {
    const id = crypto.randomUUID();
    this.subscribers.set(id, { id, sessionId, listener });

    if (lastEventId) {
      const idx = this.history.findIndex((evt) => evt.eventId === lastEventId);
      const lastSequence = idx === -1 ? eventSequence(lastEventId) : null;

      const missed =
        idx !== -1
          ? this.history.slice(idx + 1)
          : lastSequence === null
            ? []
            : this.history.filter((evt) => {
                const sequence = eventSequence(evt.eventId);
                return sequence !== null && sequence > lastSequence;
              });

      for (const evt of missed) {
        if (sessionId === null || evt.sessionId === sessionId) {
          listener(evt);
        }
      }
    }

    return () => {
      this.subscribers.delete(id);
    };
  }

  activeConnectionCount(): number {
    return this.subscribers.size;
  }
}
