import { trace, type Span } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
import type { PgVectorStore } from "@matrix-agent/core-infra";

export interface TelemetrySpanRecord {
  traceId: string;
  spanId: string;
  name: string;
  status: "ok" | "error";
  startTime: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  errorMessage?: string;
}

export interface TelemetrySummary {
  serviceName: string;
  otelEnabled: boolean;
  otlpEndpoint: string | null;
  totalSpans: number;
  errorCount: number;
  avgDurationMs: number;
  byOperation: Record<string, { count: number; avgDurationMs: number; errorCount: number }>;
}

const MAX_SPANS = 200;

/**
 * Lightweight OpenTelemetry-native tracer & ring-buffer span collector for Matrix Agent.
 * Uses `@opentelemetry/api` spans and records structured trace telemetry for live inspection
 * via `/api/v1/telemetry/traces` (and optional OTLP export when configured).
 *
 * Note: Mastra 1.x replaced the `Telemetry` class (`@mastra/core/telemetry`) with the
 * `Observability` subsystem hosted on Mastra instances. This collector intentionally stays
 * self-contained on the raw OpenTelemetry API so it keeps working independently of the
 * per-turn ephemeral `Mastra` instances created by the chat engine.
 */
export class MatrixTelemetry {
  private readonly serviceName = "matrix-agent-mastra";
  private readonly store?: PgVectorStore;
  private readonly spans: TelemetrySpanRecord[] = [];
  private readonly otlpEndpoint: string | null;
  private readonly tracer: ReturnType<typeof trace.getTracer>;

  constructor(store?: PgVectorStore) {
    this.store = store;
    this.otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || null;

    if (this.otlpEndpoint) {
      const provider = new BasicTracerProvider({
        resource: resourceFromAttributes({
          "service.name": this.serviceName,
        }),
        spanProcessors: [
          new BatchSpanProcessor(
            new OTLPTraceExporter({
              url: this.otlpEndpoint.endsWith("/v1/traces")
                ? this.otlpEndpoint
                : `${this.otlpEndpoint.replace(/\/$/, "")}/v1/traces`,
            }),
          ),
        ],
      });
      trace.setGlobalTracerProvider(provider);
    }

    this.tracer = trace.getTracer(this.serviceName);
  }

  async withSpan<T>(
    name: string,
    attributes: Record<string, string | number | boolean>,
    fn: (traceId: string) => Promise<T>,
  ): Promise<T> {
    const startMs = Date.now();
    const startIso = new Date(startMs).toISOString();
    const fallbackTraceId = crypto.randomUUID().replace(/-/g, "");
    const fallbackSpanId = crypto.randomUUID().replace(/-/g, "").slice(0, 16);

    return this.tracer.startActiveSpan(name, async (span: Span) => {
      for (const [k, v] of Object.entries(attributes)) {
        span.setAttribute(k, v);
      }

      const ctx = span.spanContext();
      const traceId = ctx.traceId && !/^0+$/.test(ctx.traceId) ? ctx.traceId : fallbackTraceId;
      const spanId = ctx.spanId && !/^0+$/.test(ctx.spanId) ? ctx.spanId : fallbackSpanId;

      try {
        const result = await fn(traceId);
        span.setStatus({ code: 1 });
        this.recordSpan({
          traceId,
          spanId,
          name,
          status: "ok",
          startTime: startIso,
          durationMs: Date.now() - startMs,
          attributes,
        });
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        span.setStatus({ code: 2, message });
        span.recordException(err instanceof Error ? err : new Error(message));
        this.recordSpan({
          traceId,
          spanId,
          name,
          status: "error",
          startTime: startIso,
          durationMs: Date.now() - startMs,
          attributes,
          errorMessage: message,
        });
        throw err;
      } finally {
        // Re-apply attributes so callers that mutate the attributes object
        // while `fn` runs (e.g. recording output length after a turn) still
        // get the final values onto the exported OTel span.
        for (const [k, v] of Object.entries(attributes)) {
          span.setAttribute(k, v);
        }
        span.end();
      }
    });
  }

  /**
   * Records a span captured by an external subsystem (such as Mastra's native
   * Observability exporter) into the local ring buffer and PostgreSQL telemetry table.
   */
  recordExternalSpan(record: TelemetrySpanRecord): void {
    this.recordSpan(record);
  }

  private recordSpan(record: TelemetrySpanRecord): void {
    this.spans.unshift(record);
    if (this.spans.length > MAX_SPANS) {
      this.spans.length = MAX_SPANS;
    }
    if (this.store) {
      void this.store.insertTelemetrySpan(record).catch(() => {});
    }
  }

  async listSpans(limit = 50): Promise<TelemetrySpanRecord[]> {
    if (this.store) {
      try {
        return await this.store.listPersistedTelemetrySpans(limit);
      } catch {
        // Fallback to in-memory ring buffer
      }
    }
    return this.spans.slice(0, Math.min(Math.max(limit, 1), MAX_SPANS));
  }

  async getSummary(): Promise<TelemetrySummary> {
    if (this.store) {
      try {
        const stats = await this.store.getPersistedTelemetryStats();
        return {
          serviceName: this.serviceName,
          otelEnabled: true,
          otlpEndpoint: this.otlpEndpoint,
          ...stats,
        };
      } catch {
        // Fallback to in-memory ring buffer
      }
    }

    const totalSpans = this.spans.length;
    let errorCount = 0;
    let totalDuration = 0;
    const grouped = new Map<string, { count: number; totalMs: number; errors: number }>();

    for (const s of this.spans) {
      if (s.status === "error") errorCount += 1;
      totalDuration += s.durationMs;
      const prev = grouped.get(s.name) ?? { count: 0, totalMs: 0, errors: 0 };
      prev.count += 1;
      prev.totalMs += s.durationMs;
      if (s.status === "error") prev.errors += 1;
      grouped.set(s.name, prev);
    }

    const byOperation: TelemetrySummary["byOperation"] = {};
    for (const [op, stats] of grouped.entries()) {
      byOperation[op] = {
        count: stats.count,
        avgDurationMs: Math.round(stats.totalMs / Math.max(stats.count, 1)),
        errorCount: stats.errors,
      };
    }

    return {
      serviceName: this.serviceName,
      otelEnabled: true,
      otlpEndpoint: this.otlpEndpoint,
      totalSpans,
      errorCount,
      avgDurationMs: totalSpans > 0 ? Math.round(totalDuration / totalSpans) : 0,
      byOperation,
    };
  }
}
