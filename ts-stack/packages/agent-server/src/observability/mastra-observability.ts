import { SpanType } from "@mastra/core/observability";
import {
  MastraStorageExporter,
  Observability,
  SamplingStrategyType,
  type ObservabilityInstanceConfig,
  type SamplingStrategy,
} from "@mastra/observability";
import { OtelExporter } from "@mastra/otel-exporter";
import type { CoreConfig } from "@matrix-agent/core-infra";

const VALID_SPAN_TYPES = new Set<string>(Object.values(SpanType));

function resolveSamplingStrategy(config: CoreConfig): SamplingStrategy {
  switch (config.OBSERVABILITY_SAMPLING) {
    case "never":
      return { type: SamplingStrategyType.NEVER };
    case "ratio":
      return {
        type: SamplingStrategyType.RATIO,
        probability: config.OBSERVABILITY_SAMPLING_RATIO,
      };
    case "always":
    default:
      return { type: SamplingStrategyType.ALWAYS };
  }
}

/**
 * Creates the Mastra v1 native `Observability` subsystem (`@mastra/observability`).
 *
 * Replaces the former self-built `MatrixTelemetry` ring-buffer tracer and the
 * hand-rolled `ObservabilityEntrypoint` implementation. Every agent run,
 * workflow execution, tool call, and model interaction is captured as native
 * Mastra spans and routed to:
 * - `MastraStorageExporter` → the unified Mastra storage's `observability`
 *   domain (Postgres), powering Mastra Studio's Observability UI, the
 *   `@mastra/hono` `/observability/*` endpoints, and `scoreTraces`
 * - `OtelExporter` → any OTLP/HTTP-JSON collector (Jaeger, Tempo, SigNoz, …)
 *   when `OTEL_EXPORTER_OTLP_ENDPOINT` is set
 *
 * Configured from the `OBSERVABILITY_*` environment variables via `CoreConfig`.
 * Returns `undefined` when `OBSERVABILITY_ENABLED=false` so the Mastra runtime
 * boots without the observability subsystem.
 */
export function createMatrixObservability(config: CoreConfig): Observability | undefined {
  if (!config.OBSERVABILITY_ENABLED) {
    return undefined;
  }

  const excludeSpanTypes = config.OBSERVABILITY_EXCLUDE_SPAN_TYPES.filter((s): s is SpanType =>
    VALID_SPAN_TYPES.has(s),
  );

  const exporters: NonNullable<ObservabilityInstanceConfig["exporters"]> = [
    new MastraStorageExporter(),
  ];

  // Optional external OTLP backend (http/json), mirroring the legacy
  // MatrixTelemetry behavior of auto-appending `/v1/traces`.
  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (otlpEndpoint) {
    exporters.push(
      new OtelExporter({
        provider: {
          custom: {
            endpoint: otlpEndpoint.endsWith("/v1/traces")
              ? otlpEndpoint
              : `${otlpEndpoint.replace(/\/$/, "")}/v1/traces`,
            protocol: "http/json",
            headers: {},
          },
        },
      }),
    );
  }

  return new Observability({
    configs: {
      default: {
        serviceName: config.OBSERVABILITY_SERVICE_NAME,
        sampling: resolveSamplingStrategy(config),
        includeInternalSpans: config.OBSERVABILITY_INCLUDE_INTERNAL_SPANS,
        excludeSpanTypes,
        serializationOptions: {
          maxStringLength: config.OBSERVABILITY_MAX_STRING_LENGTH,
        },
        exporters,
      },
    },
    // Registry-level sensitive-data redaction for every configured instance.
    // Set to `false` when `OBSERVABILITY_REDACT_SENSITIVE_DATA=false`.
    sensitiveDataFilter: config.OBSERVABILITY_REDACT_SENSITIVE_DATA ? {} : false,
  });
}
