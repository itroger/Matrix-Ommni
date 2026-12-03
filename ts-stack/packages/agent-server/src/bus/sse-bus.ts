import type { CodeDiffPayload, EngineKind, OmniSSEEvent } from "@matrix-agent/shared-types";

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
    return {
      ...snap,
      tools: snap.tools.map((t) => ({ ...t })),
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
          diffs: [],
          startedAt: event.timestamp,
          updatedAt: event.timestamp,
        });
        break;
      }
      case "message.delta": {
        const snap = this.activeStreams.get(sessionId);
        if (snap && snap.messageId === event.payload.messageId) {
          snap.content += event.payload.delta;
          if (event.payload.reasoningDelta) {
            snap.reasoning += event.payload.reasoningDelta;
          }
          snap.updatedAt = event.timestamp;
        }
        break;
      }
      case "tool.call": {
        const snap = this.activeStreams.get(sessionId);
        if (snap) {
          snap.tools.push({
            callId: event.payload.callId,
            engine: event.payload.engine,
            toolName: event.payload.toolName,
            args: event.payload.args,
            status: "running",
            startedAt: event.timestamp,
          });
          snap.updatedAt = event.timestamp;
        }
        break;
      }
      case "tool.result": {
        const snap = this.activeStreams.get(sessionId);
        if (snap) {
          const tool = snap.tools.find((t) => t.callId === event.payload.callId);
          if (tool) {
            tool.status = event.payload.ok ? "success" : "error";
            tool.result = event.payload.result;
            tool.completedAt = event.timestamp;
          }
          snap.updatedAt = event.timestamp;
        }
        break;
      }
      case "code.diff": {
        const snap = this.activeStreams.get(sessionId);
        if (snap) {
          snap.diffs = [
            event.payload,
            ...snap.diffs.filter((d) => d.filePath !== event.payload.filePath),
          ];
          snap.updatedAt = event.timestamp;
        }
        break;
      }
      case "message.completed":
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
