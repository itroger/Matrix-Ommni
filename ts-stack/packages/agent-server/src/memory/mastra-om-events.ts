import {
  omEventFromChunk,
  type OmEvent,
  type OmStreamPart,
} from "@mastra/core/memory/om-events";

export type { OmEvent, OmStreamPart };

export interface RecordedOmEvent {
  id: string;
  timestamp: string;
  threadId?: string;
  event: OmEvent;
}

export interface OmThreadState {
  threadId: string;
  lastStatus?: Extract<OmEvent, { type: "om_status" }>;
  observationCount: number;
  reflectionCount: number;
  failureCount: number;
  activationCount: number;
  lastEventAt: string;
  lastObservations?: string;
  currentTask?: string;
}

export interface OmTrackerSnapshot {
  totalEvents: number;
  byType: Record<string, number>;
  threads: OmThreadState[];
  recentEvents: RecordedOmEvent[];
}

export type OmEventListener = (record: RecordedOmEvent) => void;

const DEFAULT_MAX_OM_EVENTS = 256;

/**
 * Extracts a normalized `OmStreamPart` from either a raw `data-om-*` chunk or a
 * Mastra VNext `ChunkType` envelope (`{ type: "data-om-*", data | payload }`).
 */
export function extractOmStreamPart(chunk: unknown): OmStreamPart | null {
  if (!chunk || typeof chunk !== "object") return null;
  const record = chunk as Record<string, unknown>;
  if (typeof record.type !== "string" || !record.type.startsWith("data-om-")) {
    return null;
  }
  const data = "data" in record ? record.data : record.payload;
  return {
    type: record.type,
    data,
  };
}

/**
 * Translates any incoming agent stream chunk into a typed Mastra `OmEvent`
 * using `@mastra/core/memory/om-events`'s `omEventFromChunk()`.
 */
export function translateOmChunk(
  chunk: unknown,
  fallbackThreadId?: string,
): OmEvent | undefined {
  const part = extractOmStreamPart(chunk);
  if (!part) return undefined;
  return omEventFromChunk(part, fallbackThreadId);
}

/**
 * Tracks Observational Memory (`@mastra/core/memory/om-events`) lifecycle events
 * across active agent streams and threads:
 * - Translates raw `data-om-*` chunks via `omEventFromChunk()`
 * - Maintains per-thread OM window status (`om_status`) & counters
 * - Retains a bounded ring buffer for inspection via `{MASTRA_API_PREFIX}/matrix/memory/om/events`
 * - Notifies live subscribers (e.g., SSE bus)
 */
export class MatrixOmEventTracker {
  private readonly maxEvents: number;
  private readonly events: RecordedOmEvent[] = [];
  private readonly threads = new Map<string, OmThreadState>();
  private readonly byType = new Map<string, number>();
  private readonly listeners = new Set<OmEventListener>();
  private seq = 0;

  constructor(options?: { maxEvents?: number }) {
    this.maxEvents = Math.max(16, options?.maxEvents ?? DEFAULT_MAX_OM_EVENTS);
  }

  /**
   * Processes a stream chunk; if it is a valid `data-om-*` Observational Memory
   * chunk, translates it via `omEventFromChunk`, records it, updates thread
   * metrics, and notifies subscribers.
   */
  processChunk(chunk: unknown, fallbackThreadId?: string): OmEvent | undefined {
    const event = translateOmChunk(chunk, fallbackThreadId);
    if (!event) return undefined;
    this.recordEvent(event, fallbackThreadId);
    return event;
  }

  /**
   * Records an already-translated `OmEvent`.
   */
  recordEvent(event: OmEvent, fallbackThreadId?: string): RecordedOmEvent {
    const resolvedThreadId =
      ("threadId" in event && typeof event.threadId === "string" && event.threadId.length > 0
        ? event.threadId
        : undefined) ?? fallbackThreadId;

    const record: RecordedOmEvent = {
      id: `om_${++this.seq}`,
      timestamp: new Date().toISOString(),
      threadId: resolvedThreadId,
      event,
    };

    this.events.push(record);
    while (this.events.length > this.maxEvents) {
      this.events.shift();
    }

    this.byType.set(event.type, (this.byType.get(event.type) ?? 0) + 1);

    if (resolvedThreadId) {
      this.updateThreadState(resolvedThreadId, event, record.timestamp);
    }

    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Isolate subscriber errors so agent streams never break
      }
    }

    return record;
  }

  private updateThreadState(threadId: string, event: OmEvent, timestamp: string): void {
    const existing: OmThreadState = this.threads.get(threadId) ?? {
      threadId,
      observationCount: 0,
      reflectionCount: 0,
      failureCount: 0,
      activationCount: 0,
      lastEventAt: timestamp,
    };

    existing.lastEventAt = timestamp;

    switch (event.type) {
      case "om_status":
        existing.lastStatus = event;
        break;
      case "om_observation_end":
        existing.observationCount += 1;
        if (event.observations) {
          existing.lastObservations = event.observations;
        }
        if (event.currentTask) {
          existing.currentTask = event.currentTask;
        }
        break;
      case "om_reflection_end":
        existing.reflectionCount += 1;
        if (event.observations) {
          existing.lastObservations = event.observations;
        }
        break;
      case "om_observation_failed":
      case "om_reflection_failed":
      case "om_buffering_failed":
        existing.failureCount += 1;
        break;
      case "om_activation":
        existing.activationCount += 1;
        break;
      default:
        break;
    }

    this.threads.set(threadId, existing);
  }

  subscribe(listener: OmEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getThreadState(threadId: string): OmThreadState | undefined {
    return this.threads.get(threadId);
  }

  getRecentEvents(filter?: {
    threadId?: string;
    type?: OmEvent["type"];
    limit?: number;
  }): RecordedOmEvent[] {
    let list = this.events;
    if (filter?.threadId) {
      list = list.filter((e) => e.threadId === filter.threadId);
    }
    if (filter?.type) {
      list = list.filter((e) => e.event.type === filter.type);
    }
    const limit = Math.max(1, Math.min(this.maxEvents, filter?.limit ?? 50));
    return list.slice(-limit);
  }

  getSnapshot(threadId?: string): OmTrackerSnapshot {
    const threads = threadId
      ? [this.threads.get(threadId)].filter((t): t is OmThreadState => Boolean(t))
      : Array.from(this.threads.values());
    return {
      totalEvents: this.events.length,
      byType: Object.fromEntries(this.byType.entries()),
      threads,
      recentEvents: this.getRecentEvents({ threadId, limit: 50 }),
    };
  }

  clear(threadId?: string): void {
    if (!threadId) {
      this.events.length = 0;
      this.threads.clear();
      this.byType.clear();
      return;
    }
    this.threads.delete(threadId);
    for (let i = this.events.length - 1; i >= 0; i--) {
      if (this.events[i]?.threadId === threadId) {
        this.events.splice(i, 1);
      }
    }
  }
}

/**
 * Creates a pass-through `TransformStream` that observes every chunk on a
 * Mastra agent stream, translates any `data-om-*` chunk via `omEventFromChunk`,
 * and records it in `tracker` without modifying or delaying the stream.
 */
export function createOmStreamTransform<TChunk>(
  tracker: MatrixOmEventTracker,
  options?: {
    threadId?: string;
    onEvent?: (event: OmEvent) => void;
  },
): TransformStream<TChunk, TChunk> {
  return new TransformStream<TChunk, TChunk>({
    transform(chunk, controller) {
      const omEvent = tracker.processChunk(chunk, options?.threadId);
      if (omEvent && options?.onEvent) {
        try {
          options.onEvent(omEvent);
        } catch {
          // Non-fatal observer hook
        }
      }
      controller.enqueue(chunk);
    },
  });
}
