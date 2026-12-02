import type { OmniSSEEvent } from "@matrix-agent/shared-types";

export type SSEListener = (event: OmniSSEEvent) => void;

interface Subscriber {
  id: string;
  sessionId: string | null; // null = global cross-session subscriber (macOS/iOS notifications)
  listener: SSEListener;
}

/**
 * Global SSE Event Bus for Matrix Agent.
 * Fans out streaming tokens, code diffs, and approval requests to all connected devices
 * (CLI, Web, macOS, iPhone) and keeps a bounded ring buffer for `Last-Event-ID` replay.
 */
export class SSEEventBus {
  private readonly subscribers = new Map<string, Subscriber>();
  private readonly history: OmniSSEEvent[] = [];
  private readonly maxHistory: number;
  private sequence = 0;

  constructor(maxHistory = 500) {
    this.maxHistory = maxHistory;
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
      if (idx !== -1) {
        const missed = this.history.slice(idx + 1);
        for (const evt of missed) {
          if (sessionId === null || evt.sessionId === sessionId) {
            listener(evt);
          }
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
