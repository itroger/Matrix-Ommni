import { randomBytes, randomUUID } from "node:crypto";
import type { Mastra } from "@mastra/core";
import {
  scoreTrace,
  scoreTraceBatch,
  scoreTraces,
  scoreTracesWorkflow,
  type ScoreTraceBatchResult,
  type ScoreTraceBatchTarget,
} from "@mastra/core/evals/scoreTraces";
import type { IMastraLogger } from "@mastra/core/logger";
import {
  buildSpanPreviews,
  describeSpanError,
  describeSpanInput,
  describeSpanOutput,
  formatTraceparent,
  InternalSpans,
  noOpLoggerContext,
  noOpMetricsContext,
  SamplingStrategyType,
  SpanType,
  TracingEventType,
  type AIModelGenerationSpan,
  type AnyExportedSpan,
  type AnyRecordedSpan,
  type AnySpan,
  type ChildEventOptions,
  type ChildSpanOptions,
  type ConfigSelector,
  type ConfigSelectorOptions,
  type CorrelationContext,
  type EndGenerationOptions,
  type EndSpanOptions,
  type EntityType,
  type ErrorSpanOptions,
  type ExportedSpan,
  type FeedbackInput,
  type IModelSpanTracker,
  type LoggerContext,
  type MetricsContext,
  type ModelSpanTrackerOptions,
  type ObservabilityBridge,
  type ObservabilityEntrypoint,
  type ObservabilityExporter,
  type ObservabilityInstance,
  type ObservabilityInstanceConfig,
  type RecordedTrace,
  type SamplingStrategy,
  type ScoreInput,
  type Span,
  type SpanErrorInfo,
  type SpanLink,
  type SpanOutcome,
  type SpanOutputProcessor,
  type SpanSnapshot,
  type SpanStopReason,
  type SpanTermination,
  type SpanTypeMap,
  type StartSpanOptions,
  type TraceState,
  type TracingContext,
  type TracingEvent,
  type TracingPolicy,
  type UpdateSpanOptions,
} from "@mastra/core/observability";
import { TraceStatus } from "@mastra/core/storage";
import type { CoreConfig } from "@matrix-agent/core-infra";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

// ---------------------------------------------------------------------------
// Helpers: W3C-compatible IDs & Sensitive Data Redaction
// ---------------------------------------------------------------------------

function generateTraceId(): string {
  return randomBytes(16).toString("hex");
}

function generateSpanId(): string {
  return randomBytes(8).toString("hex");
}

function isValidHexId(value: string | undefined, length: number): value is string {
  return (
    typeof value === "string" &&
    value.length === length &&
    /^[0-9a-f]+$/i.test(value) &&
    !/^0+$/.test(value)
  );
}

/**
 * Evaluates Mastra's `TracingPolicy.internal` bitmask (`InternalSpans`) against
 * a span's type so internal workflow machinery (e.g. `execution-workflow`,
 * `agentic-loop`) stays hidden without accidentally hiding child `MODEL_GENERATION`,
 * `MODEL_STEP`, `MODEL_INFERENCE`, or `TOOL_CALL` spans.
 */
function isSpanInternalByPolicy(spanType: SpanType, policy?: TracingPolicy): boolean {
  const mask = policy?.internal;
  if (!mask) return false;
  if ((mask & InternalSpans.ALL) === InternalSpans.ALL) return true;

  switch (spanType) {
    case SpanType.WORKFLOW_RUN:
    case SpanType.WORKFLOW_STEP:
    case SpanType.WORKFLOW_CONDITIONAL:
    case SpanType.WORKFLOW_CONDITIONAL_EVAL:
    case SpanType.WORKFLOW_PARALLEL:
    case SpanType.WORKFLOW_LOOP:
    case SpanType.WORKFLOW_SLEEP:
    case SpanType.WORKFLOW_WAIT_EVENT:
      return (mask & InternalSpans.WORKFLOW) !== 0;
    case SpanType.AGENT_RUN:
      return (mask & InternalSpans.AGENT) !== 0;
    case SpanType.TOOL_CALL:
    case SpanType.MCP_TOOL_CALL:
      return (mask & InternalSpans.TOOL) !== 0;
    case SpanType.MODEL_GENERATION:
    case SpanType.MODEL_STEP:
    case SpanType.MODEL_INFERENCE:
    case SpanType.MODEL_CHUNK:
      return (mask & InternalSpans.MODEL) !== 0;
    default:
      return false;
  }
}

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(api[-_]?key|authorization|bearer|password|passwd|secret|token|cookie|credential|private[-_]?key)($|[_-])/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
];

function redactString(value: string, maxLength: number): string {
  let out = value;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  if (out.length > maxLength) {
    return `${out.slice(0, maxLength)}…[truncated ${out.length - maxLength} chars]`;
  }
  return out;
}

function sanitizeValue(
  value: unknown,
  options: { maxStringLength: number; redact: boolean },
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return options.redact
      ? redactString(value, options.maxStringLength)
      : value.length > options.maxStringLength
        ? `${value.slice(0, options.maxStringLength)}…[truncated]`
        : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: options.redact ? redactString(value.message, options.maxStringLength) : value.message,
    };
  }
  if (typeof value !== "object") return String(value);
  if (depth >= 8) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);

  if (Array.isArray(value)) {
    const limit = Math.min(value.length, 50);
    const result: unknown[] = [];
    for (let i = 0; i < limit; i++) {
      result.push(sanitizeValue(value[i], options, depth + 1, seen));
    }
    if (value.length > limit) {
      result.push(`[+${value.length - limit} more items]`);
    }
    return result;
  }

  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  const limit = Math.min(entries.length, 50);
  for (let i = 0; i < limit; i++) {
    const [key, val] = entries[i]!;
    if (options.redact && SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = sanitizeValue(val, options, depth + 1, seen);
    }
  }
  return out;
}

/**
 * Built-in `SpanOutputProcessor` that redacts sensitive credentials/keys and
 * bounds oversized string payloads before spans are persisted or exported.
 */
export class SensitiveDataSpanProcessor implements SpanOutputProcessor {
  readonly name = "matrix-sensitive-data-processor";
  private readonly redact: boolean;
  private readonly maxStringLength: number;

  constructor(options?: { redact?: boolean; maxStringLength?: number }) {
    this.redact = options?.redact ?? true;
    this.maxStringLength = options?.maxStringLength ?? 16_384;
  }

  process(span?: AnySpan): AnySpan | undefined {
    if (!span) return undefined;
    const opts = { redact: this.redact, maxStringLength: this.maxStringLength };
    if (span.input !== undefined) {
      span.input = sanitizeValue(span.input, opts) as typeof span.input;
    }
    if (span.output !== undefined) {
      span.output = sanitizeValue(span.output, opts) as typeof span.output;
    }
    if (span.metadata) {
      span.metadata = sanitizeValue(span.metadata, opts) as Record<string, unknown>;
    }
    if (span.attributes) {
      span.attributes = sanitizeValue(span.attributes, opts) as typeof span.attributes;
    }
    if (span.errorInfo?.message) {
      span.errorInfo = {
        ...span.errorInfo,
        message: this.redact
          ? redactString(span.errorInfo.message, this.maxStringLength)
          : span.errorInfo.message,
      };
    }
    return span;
  }

  async shutdown(): Promise<void> {
    // Stateless processor
  }
}

// ---------------------------------------------------------------------------
// Mastra Storage Exporter (`storage.getStore("observability")` + Telemetry Bridge)
// ---------------------------------------------------------------------------

/**
 * Persists Mastra observability spans into `mastra.getStorage().getStore("observability")`
 * (enabling Mastra Studio's Observability UI and `@mastra/core/evals/scoreTraces`)
 * and optionally mirrors completed root/agent/workflow spans to `MatrixTelemetry`.
 */
export class MatrixStorageObservabilityExporter implements ObservabilityExporter {
  readonly name = "matrix-storage-observability-exporter";
  private mastra?: Mastra;
  private readonly telemetry?: MatrixTelemetry;
  private readonly pending = new Set<Promise<void>>();
  private readonly spanChains = new Map<string, Promise<void>>();
  private readonly persistedSpans = new Set<string>();
  private exportedCount = 0;

  constructor(options?: { telemetry?: MatrixTelemetry }) {
    this.telemetry = options?.telemetry;
  }

  init(options: { mastra?: Mastra }): void {
    this.mastra = options.mastra;
  }

  getStats(): { exportedEvents: number; persistedSpans: number; pendingWrites: number } {
    return {
      exportedEvents: this.exportedCount,
      persistedSpans: this.persistedSpans.size,
      pendingWrites: this.pending.size,
    };
  }

  private track(promise: Promise<void>): Promise<void> {
    this.pending.add(promise);
    return promise.finally(() => {
      this.pending.delete(promise);
    });
  }

  async exportTracingEvent(event: TracingEvent): Promise<void> {
    this.exportedCount += 1;
    const spanKey = `${event.exportedSpan.traceId}:${event.exportedSpan.id}`;
    const prev = this.spanChains.get(spanKey) ?? Promise.resolve();
    const task = prev
      .then(() => this.persistEvent(event))
      .catch(() => {
        // Observability persistence must never crash agent or workflow execution.
      });
    this.spanChains.set(spanKey, task);
    void task.finally(() => {
      if (this.spanChains.get(spanKey) === task) {
        this.spanChains.delete(spanKey);
      }
    });
    await this.track(task);
  }

  private async persistEvent(event: TracingEvent): Promise<void> {
    const span = event.exportedSpan;
    const storage = this.mastra?.getStorage();
    const obsStore = storage ? await storage.getStore("observability") : undefined;

    if (obsStore) {
      const previews = buildSpanPreviews(span);
      const spanKey = `${span.traceId}:${span.id}`;

      if (event.type === TracingEventType.SPAN_STARTED || !this.persistedSpans.has(spanKey)) {
        this.persistedSpans.add(spanKey);
        await obsStore.createSpan({
          span: {
            traceId: span.traceId,
            spanId: span.id,
            parentSpanId: span.parentSpanId ?? null,
            name: span.name,
            spanType: span.type,
            isEvent: span.isEvent,
            startedAt: span.startTime,
            endedAt: span.endTime ?? null,
            entityType: span.entityType ?? null,
            entityId: span.entityId ?? null,
            entityName: span.entityName ?? null,
            entityVersionId: span.entityVersionId ?? null,
            parentEntityType: span.parentEntityType ?? null,
            parentEntityId: span.parentEntityId ?? null,
            parentEntityName: span.parentEntityName ?? null,
            parentEntityVersionId: span.parentEntityVersionId ?? null,
            rootEntityType: span.rootEntityType ?? null,
            rootEntityId: span.rootEntityId ?? null,
            rootEntityName: span.rootEntityName ?? null,
            rootEntityVersionId: span.rootEntityVersionId ?? null,
            serviceName: span.serviceName ?? null,
            userId:
              typeof span.metadata?.userId === "string" ? span.metadata.userId : null,
            organizationId:
              typeof span.metadata?.organizationId === "string"
                ? span.metadata.organizationId
                : null,
            resourceId:
              typeof span.metadata?.resourceId === "string" ? span.metadata.resourceId : null,
            runId: typeof span.metadata?.runId === "string" ? span.metadata.runId : null,
            sessionId:
              typeof span.metadata?.sessionId === "string" ? span.metadata.sessionId : null,
            threadId:
              typeof span.metadata?.threadId === "string" ? span.metadata.threadId : null,
            requestId:
              typeof span.metadata?.requestId === "string" ? span.metadata.requestId : null,
            environment:
              typeof span.metadata?.environment === "string"
                ? span.metadata.environment
                : null,
            source:
              typeof span.metadata?.source === "string" ? span.metadata.source : null,
            attributes: (span.attributes as Record<string, unknown> | undefined) ?? null,
            metadata: (span.metadata as Record<string, unknown> | undefined) ?? null,
            tags: span.tags ?? null,
            links: span.links ?? null,
            input: span.input ?? null,
            output: span.output ?? null,
            error: span.errorInfo ?? null,
            requestContext: span.requestContext ?? null,
            inputPreview: previews.inputPreview,
            outputPreview: previews.outputPreview,
            errorPreview: previews.errorPreview,
            model: span.model ?? null,
            provider: span.provider ?? null,
            outcome: span.outcome ?? null,
            stopReason: span.stopReason ?? null,
            stopReasonContext: span.stopReasonContext ?? null,
            timeToFirstTokenMs: span.timeToFirstTokenMs ?? null,
            errorCount: span.errorCount ?? null,
          },
        });
      } else {
        await obsStore.updateSpan({
          traceId: span.traceId,
          spanId: span.id,
          updates: {
            endedAt: span.endTime ?? null,
            attributes: (span.attributes as Record<string, unknown> | undefined) ?? null,
            metadata: (span.metadata as Record<string, unknown> | undefined) ?? null,
            links: span.links ?? null,
            input: span.input ?? null,
            output: span.output ?? null,
            error: span.errorInfo ?? null,
            inputPreview: previews.inputPreview,
            outputPreview: previews.outputPreview,
            errorPreview: previews.errorPreview,
            model: span.model ?? null,
            provider: span.provider ?? null,
            outcome: span.outcome ?? null,
            stopReason: span.stopReason ?? null,
            stopReasonContext: span.stopReasonContext ?? null,
            timeToFirstTokenMs: span.timeToFirstTokenMs ?? null,
            errorCount: span.errorCount ?? null,
          },
        });
      }
    }

    // Mirror completed root spans to MatrixTelemetry so /api/v1/telemetry/traces stays unified.
    if (
      this.telemetry &&
      event.type === TracingEventType.SPAN_ENDED &&
      span.isRootSpan
    ) {
      const durationMs = span.endTime
        ? Math.max(0, span.endTime.getTime() - span.startTime.getTime())
        : 0;
      const attrs: Record<string, string | number | boolean> = {
        "mastra.span_type": span.type,
        "mastra.service": span.serviceName ?? "matrix-agent-mastra",
      };
      if (span.entityName) attrs["mastra.entity_name"] = span.entityName;
      if (span.entityId) attrs["mastra.entity_id"] = span.entityId;
      if (span.model) attrs["mastra.model"] = span.model;
      if (span.provider) attrs["mastra.provider"] = span.provider;
      this.telemetry.recordExternalSpan({
        traceId: span.traceId,
        spanId: span.id,
        name: `mastra.${span.type}:${span.name}`,
        status: span.errorInfo ? "error" : "ok",
        startTime: span.startTime.toISOString(),
        durationMs,
        attributes: attrs,
        ...(span.errorInfo?.message ? { errorMessage: span.errorInfo.message } : {}),
      });
    }
  }

  async addScoreToTrace(args: {
    traceId: string;
    spanId?: string;
    score: number;
    reason?: string;
    scorerName: string;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    const storage = this.mastra?.getStorage();
    if (!storage) return;
    const obsStore = await storage.getStore("observability");
    const scoresStore = await storage.getStore("scores");
    if (!scoresStore) return;

    const targetTrace = obsStore ? await obsStore.getTrace({ traceId: args.traceId }) : null;
    const targetSpan = args.spanId
      ? targetTrace?.spans.find((s) => s.spanId === args.spanId)
      : targetTrace?.spans.find((s) => s.parentSpanId === null);

    const saved = await scoresStore.saveScore({
      runId: randomUUID(),
      scorerId: args.scorerName,
      scorer: {
        id: args.scorerName,
        name: args.scorerName,
      },
      score: args.score,
      reason: args.reason,
      traceId: args.traceId,
      spanId: targetSpan?.spanId ?? args.spanId,
      entityId: targetSpan?.entityId ?? targetSpan?.entityName ?? "unknown",
      entityType: targetSpan?.spanType ?? SpanType.AGENT_RUN,
      entity: {
        traceId: args.traceId,
        ...(targetSpan?.spanId || args.spanId
          ? { spanId: targetSpan?.spanId ?? args.spanId }
          : {}),
      },
      source: "TEST",
      input: targetSpan?.input ?? null,
      output: targetSpan?.output ?? null,
      metadata: args.metadata,
    } as unknown as Parameters<typeof scoresStore.saveScore>[0]);

    if (obsStore && targetSpan) {
      const existingLinks = Array.isArray(targetSpan.links) ? targetSpan.links : [];
      await obsStore.updateSpan({
        traceId: args.traceId,
        spanId: targetSpan.spanId,
        updates: {
          links: [
            ...existingLinks,
            {
              type: "score",
              scoreId: saved.score.id,
              scorerId: args.scorerName,
              score: args.score,
              createdAt: saved.score.createdAt,
            },
          ],
        },
      });
    }
  }

  async flush(): Promise<void> {
    if (this.pending.size === 0) return;
    await Promise.allSettled([...this.pending]);
  }

  async shutdown(): Promise<void> {
    await this.flush();
  }
}

// ---------------------------------------------------------------------------
// Span & ModelSpanTracker Implementations (`@mastra/core/observability`)
// ---------------------------------------------------------------------------

class MatrixModelSpanTracker implements IModelSpanTracker {
  private readonly modelSpan: MatrixObservabilitySpan<SpanType.MODEL_GENERATION>;
  private readonly agentRunSpan?: Span<SpanType.AGENT_RUN>;
  private currentStepSpan?: MatrixObservabilitySpan<SpanType.MODEL_STEP>;
  private currentInferenceSpan?: MatrixObservabilitySpan<SpanType.MODEL_INFERENCE>;
  private stepIndex = 0;
  private deferStepClose = false;
  private pendingStepFinishPayload: unknown = undefined;
  private completionStartTime?: Date;
  private timeToFirstTokenMs?: number;

  constructor(
    modelSpan: MatrixObservabilitySpan<SpanType.MODEL_GENERATION>,
    options?: ModelSpanTrackerOptions,
  ) {
    this.modelSpan = modelSpan;
    this.agentRunSpan = options?.agentRunSpan;
  }

  getTracingContext(): TracingContext {
    return {
      currentSpan: this.currentInferenceSpan ?? this.currentStepSpan ?? this.modelSpan,
    };
  }

  setDeferStepClose(defer: boolean): void {
    this.deferStepClose = defer;
  }

  exportCurrentStep(): SpanSnapshot<SpanType.MODEL_STEP> | undefined {
    return this.currentStepSpan?.snapshot();
  }

  getPendingStepFinishPayload(): unknown {
    return this.pendingStepFinishPayload;
  }

  setStepIndex(index: number): void {
    this.stepIndex = index;
  }

  getStepIndex(): number {
    return this.stepIndex;
  }

  getCompletionStartTime(): Date | undefined {
    return this.completionStartTime;
  }

  getTimeToFirstTokenMs(): number | undefined {
    return this.timeToFirstTokenMs;
  }

  startStep(payload?: { inputMessages?: unknown }): void {
    if (this.currentStepSpan && !this.currentStepSpan.endTime && !this.deferStepClose) {
      this.currentStepSpan.end();
    }
    const idx = this.stepIndex++;
    this.currentStepSpan = this.modelSpan.createChildSpan({
      type: SpanType.MODEL_STEP,
      name: `model-step-${idx}`,
      attributes: {
        stepIndex: idx,
        model: this.modelSpan.attributes?.model,
        provider: this.modelSpan.attributes?.provider,
      },
      input: payload?.inputMessages as Span<SpanType.MODEL_STEP>["input"],
    }) as MatrixObservabilitySpan<SpanType.MODEL_STEP>;
  }

  startInference(payload?: { inputMessages?: unknown }): void {
    const parent = this.currentStepSpan ?? this.modelSpan;
    this.currentInferenceSpan = parent.createChildSpan({
      type: SpanType.MODEL_INFERENCE,
      name: `model-inference-${Math.max(0, this.stepIndex - 1)}`,
      attributes: {
        stepIndex: Math.max(0, this.stepIndex - 1),
        model: this.modelSpan.attributes?.model,
        provider: this.modelSpan.attributes?.provider,
      },
      input: payload?.inputMessages as Span<SpanType.MODEL_INFERENCE>["input"],
    }) as MatrixObservabilitySpan<SpanType.MODEL_INFERENCE>;
  }

  recordChunk(): void {
    if (!this.completionStartTime) {
      const now = new Date();
      this.completionStartTime = now;
      const origin = this.currentInferenceSpan?.startTime ?? this.modelSpan.startTime;
      this.timeToFirstTokenMs = Math.max(0, now.getTime() - origin.getTime());
      if (this.agentRunSpan) {
        this.agentRunSpan.update({
          attributes: {
            completionStartTime: now,
            timeToFirstTokenMs: this.timeToFirstTokenMs,
          },
        });
      }
    }
  }

  wrapStream<T extends { pipeThrough: Function }>(stream: T): T {
    return stream;
  }

  wrapInferenceStream<T extends { pipeThrough: Function }>(stream: T): T {
    return stream;
  }

  updateGeneration(options: UpdateSpanOptions<SpanType.MODEL_GENERATION>): void {
    this.modelSpan.update(options);
  }

  reportGenerationError(options: ErrorSpanOptions<SpanType.MODEL_GENERATION>): void {
    if (this.currentInferenceSpan && !this.currentInferenceSpan.endTime) {
      this.currentInferenceSpan.error({ error: options.error, endSpan: true });
    }
    if (this.currentStepSpan && !this.currentStepSpan.endTime) {
      this.currentStepSpan.error({ error: options.error, endSpan: true });
    }
    this.modelSpan.error(options);
  }

  endAttempt(termination: SpanTermination): void {
    if (this.currentInferenceSpan && !this.currentInferenceSpan.endTime) {
      this.currentInferenceSpan.end({
        outcome: termination.outcome,
        stopReason: termination.stopReason,
      });
    }
  }

  failInference(error: Error): void {
    if (this.currentInferenceSpan && !this.currentInferenceSpan.endTime) {
      this.currentInferenceSpan.error({ error, endSpan: true });
    }
  }

  endGeneration(options?: EndGenerationOptions): void {
    if (this.currentInferenceSpan && !this.currentInferenceSpan.endTime) {
      this.currentInferenceSpan.end({
        output: options?.output as Span<SpanType.MODEL_INFERENCE>["output"],
        attributes: {
          completionStartTime: this.completionStartTime,
          timeToFirstTokenMs: this.timeToFirstTokenMs,
        },
      });
    }
    if (this.currentStepSpan && !this.currentStepSpan.endTime) {
      this.currentStepSpan.end({
        output: options?.output as Span<SpanType.MODEL_STEP>["output"],
        attributes: {
          completionStartTime: this.completionStartTime,
          timeToFirstTokenMs: this.timeToFirstTokenMs,
        },
      });
    }

    const usageAttrs = options?.usage
      ? {
          inputTokens: options.usage.inputTokens,
          outputTokens: options.usage.outputTokens,
        }
      : undefined;

    this.modelSpan.end({
      output: options?.output,
      metadata: options?.metadata,
      outcome: options?.outcome,
      stopReason: options?.stopReason,
      stopReasonContext: options?.stopReasonContext,
      attributes: {
        ...(options?.attributes ?? {}),
        ...(usageAttrs ? { usage: usageAttrs } : {}),
        ...(this.completionStartTime
          ? { completionStartTime: this.completionStartTime }
          : {}),
        ...(this.timeToFirstTokenMs !== undefined
          ? { timeToFirstTokenMs: this.timeToFirstTokenMs }
          : {}),
      },
    });
  }
}

class MatrixObservabilitySpan<TType extends SpanType> implements Span<TType> {
  readonly id: string;
  readonly traceId: string;
  name: string;
  readonly type: TType;
  entityType?: EntityType;
  entityId?: string;
  entityName?: string;
  startTime: Date;
  endTime?: Date;
  attributes?: SpanTypeMap[TType];
  metadata?: Record<string, unknown>;
  tags?: string[];
  input?: Span<TType>["input"];
  inputPreview?: string | null;
  outputPreview?: string | null;
  errorPreview?: string | null;
  output?: Span<TType>["output"];
  errorInfo?: SpanErrorInfo;
  requestContext?: Record<string, unknown>;
  readonly isEvent: boolean;
  links?: SpanLink[];
  outcome?: SpanOutcome | null;
  stopReason?: SpanStopReason | null;
  stopReasonContext?: Record<string, unknown> | null;

  readonly isInternal: boolean;
  readonly tracingPolicy?: TracingPolicy;
  readonly parent?: AnySpan;
  readonly observabilityInstance: MatrixObservabilityInstance;
  readonly traceState?: TraceState;

  private readonly children: MatrixObservabilitySpan<SpanType>[] = [];
  private readonly sampled: boolean;
  private ended = false;
  private localErrorCount = 0;

  constructor(options: {
    instance: MatrixObservabilityInstance;
    type: TType;
    name: string;
    traceId?: string;
    spanId?: string;
    parent?: AnySpan;
    isEvent?: boolean;
    isInternal?: boolean;
    sampled: boolean;
    tracingPolicy?: TracingPolicy;
    traceState?: TraceState;
    entityType?: EntityType;
    entityId?: string;
    entityName?: string;
    attributes?: SpanTypeMap[TType];
    metadata?: Record<string, unknown>;
    tags?: string[];
    input?: Span<TType>["input"];
    output?: Span<TType>["output"];
    links?: SpanLink[];
    startTime?: Date;
    endTime?: Date;
    outcome?: SpanOutcome | null;
    stopReason?: SpanStopReason | null;
    stopReasonContext?: Record<string, unknown> | null;
  }) {
    this.observabilityInstance = options.instance;
    this.type = options.type;
    this.name = options.name;
    this.parent = options.parent;
    this.traceId =
      options.parent?.traceId ??
      (isValidHexId(options.traceId, 32) ? options.traceId : generateTraceId());
    this.id = isValidHexId(options.spanId, 16) ? options.spanId : generateSpanId();
    this.isEvent = options.isEvent ?? false;
    this.isInternal = options.isInternal ?? false;
    this.sampled = options.sampled;
    this.tracingPolicy = options.tracingPolicy ?? options.parent?.tracingPolicy;
    this.traceState = options.traceState ?? options.parent?.traceState;
    this.entityType = options.entityType;
    this.entityId = options.entityId;
    this.entityName = options.entityName;
    this.attributes = options.attributes ? { ...options.attributes } : undefined;
    this.metadata = options.metadata ? { ...options.metadata } : undefined;
    this.tags = options.tags ? [...options.tags] : undefined;
    this.input = options.input;
    this.output = options.output;
    this.links = options.links ? [...options.links] : undefined;
    this.startTime = options.startTime ?? new Date();
    this.endTime = options.endTime ?? (this.isEvent ? this.startTime : undefined);
    this.outcome = options.outcome;
    this.stopReason = options.stopReason;
    this.stopReasonContext = options.stopReasonContext;

    if (this.sampled) {
      if (this.isEvent) {
        this.ended = true;
        this.observabilityInstance.__emitSpanEvent(TracingEventType.SPAN_ENDED, this);
      } else {
        this.observabilityInstance.__emitSpanEvent(TracingEventType.SPAN_STARTED, this);
      }
    }
  }

  get isRootSpan(): boolean {
    return !this.parent;
  }

  get isValid(): boolean {
    return this.sampled;
  }

  get externalTraceId(): string | undefined {
    return this.sampled ? this.traceId : undefined;
  }

  createTracker(options?: ModelSpanTrackerOptions): IModelSpanTracker | undefined {
    if (!this.sampled || this.type !== SpanType.MODEL_GENERATION) return undefined;
    return new MatrixModelSpanTracker(
      this as unknown as MatrixObservabilitySpan<SpanType.MODEL_GENERATION>,
      options,
    );
  }

  getParentSpanId(includeInternalSpans?: boolean): string | undefined {
    let cursor = this.parent;
    while (cursor) {
      if (includeInternalSpans || !cursor.isInternal) {
        return cursor.id;
      }
      cursor = cursor.parent;
    }
    return undefined;
  }

  getExportedSpanId(): string | undefined {
    if (!this.sampled) return undefined;
    if (this.observabilityInstance.__shouldExportSpan(this)) {
      return this.id;
    }
    return this.getParentSpanId(false);
  }

  findParent<T extends SpanType>(spanType: T): Span<T> | undefined {
    let cursor = this.parent;
    while (cursor) {
      if (cursor.type === spanType) return cursor as Span<T>;
      cursor = cursor.parent;
    }
    return undefined;
  }

  getCorrelationContext(): CorrelationContext {
    const root = this.findRoot();
    return {
      traceId: this.traceId,
      spanId: this.id,
      entityType: this.entityType,
      entityId: this.entityId,
      entityName: this.entityName,
      rootEntityType: root.entityType,
      rootEntityId: root.entityId,
      rootEntityName: root.entityName,
      serviceName: this.observabilityInstance.getConfig().serviceName,
      environment: this.observabilityInstance.getMastraEnvironment(),
      tags: this.tags,
    };
  }

  private findRoot(): AnySpan {
    let cursor: AnySpan = this;
    while (cursor.parent) {
      cursor = cursor.parent;
    }
    return cursor;
  }

  update(options: UpdateSpanOptions<TType>): void {
    if (this.ended || !this.sampled) return;
    if (options.input !== undefined) this.input = options.input;
    if (options.output !== undefined) this.output = options.output;
    if (options.attributes) {
      this.attributes = {
        ...(this.attributes ?? ({} as SpanTypeMap[TType])),
        ...options.attributes,
      };
    }
    if (options.metadata) {
      this.metadata = { ...(this.metadata ?? {}), ...options.metadata };
    }
    if (options.outcome !== undefined) this.outcome = options.outcome as SpanOutcome | null;
    if (options.stopReason !== undefined) {
      this.stopReason = options.stopReason as SpanStopReason | null;
    }
    if (options.stopReasonContext !== undefined) {
      this.stopReasonContext = options.stopReasonContext as Record<string, unknown> | null;
    }
    this.observabilityInstance.__emitSpanEvent(TracingEventType.SPAN_UPDATED, this);
  }

  recordError(error: Error): void {
    if (!this.sampled) return;
    this.localErrorCount += 1;
    if (!this.errorInfo) {
      this.errorInfo = {
        message: error.message,
        id: error.name,
      };
    }
  }

  error(options: ErrorSpanOptions<TType>): void {
    if (!this.sampled) return;
    const err = options.error;
    this.localErrorCount += 1;
    const errRecord = err as Error & {
      id?: string;
      details?: Record<string, unknown>;
      category?: string;
      domain?: string;
    };
    this.errorInfo = {
      message: err instanceof Error ? err.message : String(err),
      id: errRecord?.id ?? (err instanceof Error ? err.name : undefined),
      details: errRecord?.details,
      category: errRecord?.category,
      domain: errRecord?.domain,
    };
    if (options.attributes) {
      this.attributes = {
        ...(this.attributes ?? ({} as SpanTypeMap[TType])),
        ...options.attributes,
      };
    }
    if (options.metadata) {
      this.metadata = { ...(this.metadata ?? {}), ...options.metadata };
    }
    this.outcome = (options.outcome as SpanOutcome | null | undefined) ?? "error";
    if (options.stopReason !== undefined) {
      this.stopReason = options.stopReason as SpanStopReason | null;
    }
    if (options.stopReasonContext !== undefined) {
      this.stopReasonContext = options.stopReasonContext as Record<string, unknown> | null;
    }
    if (options.endSpan !== false) {
      this.end({
        outcome: this.outcome,
        stopReason: this.stopReason,
        stopReasonContext: this.stopReasonContext,
      });
    } else {
      this.observabilityInstance.__emitSpanEvent(TracingEventType.SPAN_UPDATED, this);
    }
  }

  end(options?: EndSpanOptions<TType>): void {
    if (this.ended) return;
    this.ended = true;
    this.endTime = new Date();
    if (options?.output !== undefined) this.output = options.output;
    if (options?.attributes) {
      this.attributes = {
        ...(this.attributes ?? ({} as SpanTypeMap[TType])),
        ...options.attributes,
      };
    }
    if (options?.metadata) {
      this.metadata = { ...(this.metadata ?? {}), ...options.metadata };
    }
    if (options?.outcome !== undefined) {
      this.outcome = options.outcome as SpanOutcome | null;
    } else if (!this.outcome) {
      this.outcome = this.errorInfo ? "error" : "success";
    }
    if (options?.stopReason !== undefined) {
      this.stopReason = options.stopReason as SpanStopReason | null;
    }
    if (options?.stopReasonContext !== undefined) {
      this.stopReasonContext = options.stopReasonContext as Record<string, unknown> | null;
    }
    if (this.sampled) {
      this.observabilityInstance.__emitSpanEvent(TracingEventType.SPAN_ENDED, this);
    }
  }

  endTree(options?: EndSpanOptions<TType>): void {
    for (const child of this.children) {
      if (!child.ended) {
        child.endTree();
      }
    }
    this.end(options);
  }

  createChildSpan(options: ChildSpanOptions<SpanType.MODEL_GENERATION>): AIModelGenerationSpan;
  createChildSpan<TChildType extends SpanType>(
    options: ChildSpanOptions<TChildType>,
  ): Span<TChildType>;
  createChildSpan<TChildType extends SpanType>(
    options: ChildSpanOptions<TChildType>,
  ): Span<TChildType> {
    const effectivePolicy = options.tracingPolicy ?? this.tracingPolicy;
    const child = new MatrixObservabilitySpan<TChildType>({
      instance: this.observabilityInstance,
      type: options.type,
      name: options.name,
      parent: this,
      isInternal: isSpanInternalByPolicy(options.type, effectivePolicy),
      sampled: this.sampled,
      tracingPolicy: effectivePolicy,
      traceState: this.traceState,
      entityType: options.entityType,
      entityId: options.entityId,
      entityName: options.entityName,
      attributes: options.attributes,
      metadata: options.metadata,
      input: options.input,
      links: options.links,
    });
    this.children.push(child as unknown as MatrixObservabilitySpan<SpanType>);
    return child;
  }

  createEventSpan<TChildType extends SpanType>(
    options: ChildEventOptions<TChildType>,
  ): Span<TChildType> {
    const effectivePolicy = options.tracingPolicy ?? this.tracingPolicy;
    const child = new MatrixObservabilitySpan<TChildType>({
      instance: this.observabilityInstance,
      type: options.type,
      name: options.name,
      parent: this,
      isEvent: true,
      isInternal: isSpanInternalByPolicy(options.type, effectivePolicy),
      sampled: this.sampled,
      tracingPolicy: effectivePolicy,
      traceState: this.traceState,
      entityType: options.entityType,
      entityId: options.entityId,
      entityName: options.entityName,
      attributes: options.attributes,
      metadata: options.metadata,
      output: options.output,
      links: options.links,
    });
    this.children.push(child as unknown as MatrixObservabilitySpan<SpanType>);
    return child;
  }

  exportSpan(includeInternalSpans?: boolean): ExportedSpan<TType> | undefined {
    if (!this.sampled) return undefined;
    const root = this.findRoot();
    const attrsRecord = this.attributes as Record<string, unknown> | undefined;
    const model = typeof attrsRecord?.model === "string" && attrsRecord.model ? attrsRecord.model : undefined;
    const provider =
      typeof attrsRecord?.provider === "string" && attrsRecord.provider
        ? attrsRecord.provider
        : undefined;
    const ttft =
      typeof attrsRecord?.timeToFirstTokenMs === "number"
        ? attrsRecord.timeToFirstTokenMs
        : undefined;

    return {
      id: this.id,
      traceId: this.traceId,
      parentSpanId: this.getParentSpanId(includeInternalSpans),
      name: this.name,
      type: this.type,
      isEvent: this.isEvent,
      isRootSpan: this.isRootSpan,
      isInternal: this.isInternal || undefined,
      startTime: this.startTime,
      endTime: this.endTime,
      entityType: this.entityType,
      entityId: this.entityId,
      entityName: this.entityName,
      parentEntityType: this.parent?.entityType,
      parentEntityId: this.parent?.entityId,
      parentEntityName: this.parent?.entityName,
      rootEntityType: root.entityType,
      rootEntityId: root.entityId,
      rootEntityName: root.entityName,
      serviceName:
        (typeof this.metadata?.serviceName === "string" ? this.metadata.serviceName : undefined) ??
        this.observabilityInstance.getConfig().serviceName,
      attributes: this.attributes,
      metadata: this.metadata,
      tags: this.tags,
      input: this.input,
      output: this.output,
      inputPreview: this.inputPreview,
      outputPreview: this.outputPreview,
      errorPreview: this.errorPreview,
      errorInfo: this.errorInfo,
      requestContext: this.requestContext,
      links: this.links,
      outcome: this.outcome,
      stopReason: this.stopReason,
      stopReasonContext: this.stopReasonContext,
      ...(model && provider ? { model, provider } : {}),
      ...(ttft !== undefined ? { timeToFirstTokenMs: ttft } : {}),
      ...(this.localErrorCount > 0 ? { errorCount: this.localErrorCount } : {}),
    };
  }

  snapshot(): SpanSnapshot<TType> | undefined {
    const exported = this.exportSpan(true);
    if (!exported) return undefined;
    return {
      ...exported,
      traceState: this.traceState,
    };
  }

  async executeInContext<T>(fn: () => Promise<T>): Promise<T> {
    return fn();
  }

  executeInContextSync<T>(fn: () => T): T {
    return fn();
  }
}

// ---------------------------------------------------------------------------
// ObservabilityInstance Implementation
// ---------------------------------------------------------------------------

export class MatrixObservabilityInstance implements ObservabilityInstance {
  private readonly config: ObservabilityInstanceConfig;
  private readonly exporters: ObservabilityExporter[];
  private readonly processors: SpanOutputProcessor[];
  private readonly excludedSpanTypes: Set<SpanType>;
  private logger?: IMastraLogger;
  private mastraEnvironment?: string;

  constructor(config: ObservabilityInstanceConfig) {
    this.config = config;
    this.exporters = [...(config.exporters ?? [])];
    this.processors = [...(config.spanOutputProcessors ?? [])];
    this.excludedSpanTypes = new Set(config.excludeSpanTypes ?? []);
  }

  getConfig(): Readonly<ObservabilityInstanceConfig> {
    return this.config;
  }

  getExporters(): readonly ObservabilityExporter[] {
    return this.exporters;
  }

  getSpanOutputProcessors(): readonly SpanOutputProcessor[] {
    return this.processors;
  }

  getLogger(): IMastraLogger {
    return this.logger as IMastraLogger;
  }

  getBridge(): ObservabilityBridge | undefined {
    return this.config.bridge;
  }

  getLoggerContext(_span?: AnySpan): LoggerContext {
    return noOpLoggerContext;
  }

  getMetricsContext(_span?: AnySpan): MetricsContext {
    return noOpMetricsContext;
  }

  __setLogger(logger: IMastraLogger): void {
    this.logger = logger;
    for (const exporter of this.exporters) {
      exporter.__setLogger?.(logger);
    }
  }

  getMastraEnvironment(): string | undefined {
    return this.mastraEnvironment;
  }

  __setMastraEnvironment(environment: string | undefined): void {
    this.mastraEnvironment = environment;
  }

  registerExporter(exporter: ObservabilityExporter): void {
    if (!this.exporters.includes(exporter)) {
      this.exporters.push(exporter);
    }
  }

  private shouldSample(options: StartSpanOptions<SpanType>): boolean {
    const sampling: SamplingStrategy = this.config.sampling ?? {
      type: SamplingStrategyType.ALWAYS,
    };
    switch (sampling.type) {
      case SamplingStrategyType.ALWAYS:
        return true;
      case SamplingStrategyType.NEVER:
        return false;
      case SamplingStrategyType.RATIO:
        return Math.random() < Math.min(Math.max(sampling.probability, 0), 1);
      case SamplingStrategyType.CUSTOM:
        return Boolean(
          sampling.sampler({
            requestContext: options.requestContext,
            metadata: options.metadata,
          }),
        );
      default:
        return true;
    }
  }

  __shouldExportSpan(span: AnySpan): boolean {
    if (!span.isValid) return false;
    if (span.isInternal && !this.config.includeInternalSpans) return false;
    if (this.excludedSpanTypes.has(span.type)) return false;
    return true;
  }

  __emitSpanEvent(type: TracingEventType, span: AnySpan): void {
    if (!this.__shouldExportSpan(span)) return;

    let processed: AnySpan | undefined = span;
    if (type === TracingEventType.SPAN_ENDED) {
      for (const processor of this.processors) {
        try {
          processed = processor.process(processed);
          if (!processed) return;
        } catch {
          return;
        }
      }
    }

    const exportedSpan = processed.exportSpan(this.config.includeInternalSpans);
    if (!exportedSpan) return;

    if (this.config.spanFilter && !this.config.spanFilter(exportedSpan)) {
      return;
    }

    const event: TracingEvent = {
      type,
      exportedSpan,
    } as TracingEvent;

    for (const exporter of this.exporters) {
      void exporter.exportTracingEvent(event).catch(() => {});
    }
  }

  startSpan<TType extends SpanType>(options: StartSpanOptions<TType>): Span<TType> {
    const sampled = this.shouldSample(options as StartSpanOptions<SpanType>);
    const isInternal = isSpanInternalByPolicy(options.type, options.tracingPolicy);
    const metadata: Record<string, unknown> = {
      ...(options.metadata ?? {}),
      ...(this.mastraEnvironment && !options.metadata?.environment
        ? { environment: this.mastraEnvironment }
        : {}),
    };

    return new MatrixObservabilitySpan<TType>({
      instance: this,
      type: options.type,
      name: options.name,
      traceId: options.traceId,
      parent: options.parent,
      isEvent: options.isEvent,
      isInternal,
      sampled,
      tracingPolicy: options.tracingPolicy,
      entityType: options.entityType,
      entityId: options.entityId,
      entityName: options.entityName,
      attributes: options.attributes,
      metadata,
      tags: options.tags,
      input: options.input,
      output: options.output,
      links: options.links,
    });
  }

  rebuildSpan<TType extends SpanType>(cached: SpanSnapshot<TType>): Span<TType> {
    return new MatrixObservabilitySpan<TType>({
      instance: this,
      type: cached.type,
      name: cached.name,
      traceId: cached.traceId,
      spanId: cached.id,
      isEvent: cached.isEvent,
      isInternal: cached.isInternal,
      sampled: true,
      traceState: cached.traceState,
      entityType: cached.entityType,
      entityId: cached.entityId,
      entityName: cached.entityName,
      attributes: cached.attributes,
      metadata: cached.metadata,
      tags: cached.tags,
      input: cached.input,
      output: cached.output,
      links: cached.links,
      startTime: cached.startTime,
      endTime: cached.endTime,
      outcome: (cached.outcome as SpanOutcome | null | undefined) ?? undefined,
      stopReason: (cached.stopReason as SpanStopReason | null | undefined) ?? undefined,
      stopReasonContext:
        (cached.stopReasonContext as Record<string, unknown> | null | undefined) ?? undefined,
    });
  }

  async flush(): Promise<void> {
    await Promise.allSettled(this.exporters.map((e) => e.flush()));
  }

  async shutdown(): Promise<void> {
    await this.flush();
    await Promise.allSettled([
      ...this.exporters.map((e) => e.shutdown()),
      ...this.processors.map((p) => p.shutdown()),
    ]);
  }
}

// ---------------------------------------------------------------------------
// ObservabilityEntrypoint (`new Mastra({ observability })`) + `scoreTraces`
// ---------------------------------------------------------------------------

export interface MatrixObservabilityOptions {
  enabled?: boolean;
  serviceName?: string;
  sampling?: SamplingStrategy;
  includeInternalSpans?: boolean;
  excludeSpanTypes?: SpanType[];
  redactSensitiveData?: boolean;
  maxStringLength?: number;
  telemetry?: MatrixTelemetry;
  exporters?: ObservabilityExporter[];
  spanOutputProcessors?: SpanOutputProcessor[];
}

export interface ObservabilityStatus {
  enabled: boolean;
  serviceName: string;
  sampling: SamplingStrategy["type"];
  samplingRatio?: number;
  includeInternalSpans: boolean;
  excludeSpanTypes: string[];
  redactSensitiveData: boolean;
  instances: string[];
  exporters: string[];
  storageConnected: boolean;
  stats: {
    exportedEvents: number;
    persistedSpans: number;
    pendingWrites: number;
  };
}

export interface ScoreTracesApiRequest {
  scorerId: string;
  targets: ScoreTraceBatchTarget[];
  /**
   * - `"batch"` (default): uses `@mastra/core/evals/scoreTraces` `scoreTraceBatch()` and
   *   returns per-target score results synchronously.
   * - `"workflow"`: invokes `@mastra/core/evals/scoreTraces` `scoreTraces()` which executes
   *   Mastra's internal `__batch-scoring-traces` workflow.
   */
  mode?: "batch" | "workflow";
  batchId?: string;
  datasetId?: string;
  concurrency?: number;
}

export interface ScoreTracesApiResult {
  mode: "batch" | "workflow";
  scorerId: string;
  batchId?: string;
  targetCount: number;
  scoredCount?: number;
  notScorableCount?: number;
  failedCount?: number;
  results?: Array<{
    ok: boolean;
    index: number;
    traceId: string;
    spanId?: string;
    score?: number;
    reason?: string;
    scoreId?: string;
    notScorable?: unknown;
    error?: string;
  }>;
}

/**
 * Full Mastra v1 `ObservabilityEntrypoint` implementation wired into `new Mastra({ observability })`.
 *
 * Capabilities:
 * - Captures native Mastra execution spans (`AGENT_RUN`, `MODEL_GENERATION`, `MODEL_STEP`,
 *   `MODEL_INFERENCE`, `TOOL_CALL`, `WORKFLOW_RUN`, `WORKFLOW_STEP`, `PROCESSOR_RUN`, etc.)
 * - Redacts sensitive credentials via `SensitiveDataSpanProcessor`
 * - Persists traces into `mastra.getStorage().getStore("observability")` (feeding Mastra Studio
 *   and `@mastra/core/evals/scoreTraces`)
 * - Bridges completed root spans to `MatrixTelemetry` (PostgreSQL + OTLP)
 * - Exposes `scoreTraces` / `scoreTrace` / `scoreTraceBatch` APIs for offline & batch trace scoring
 */
export class MatrixObservability implements ObservabilityEntrypoint {
  private readonly instances = new Map<string, ObservabilityInstance>();
  private defaultInstanceName?: string;
  private configSelector?: ConfigSelector;
  private mastra?: Mastra;
  private logger?: IMastraLogger;
  private readonly storageExporter: MatrixStorageObservabilityExporter;
  private readonly options: Required<
    Pick<
      MatrixObservabilityOptions,
      | "enabled"
      | "serviceName"
      | "sampling"
      | "includeInternalSpans"
      | "excludeSpanTypes"
      | "redactSensitiveData"
      | "maxStringLength"
    >
  >;

  constructor(options: MatrixObservabilityOptions = {}) {
    this.options = {
      enabled: options.enabled ?? true,
      serviceName: options.serviceName ?? "matrix-agent-mastra",
      sampling: options.sampling ?? { type: SamplingStrategyType.ALWAYS },
      includeInternalSpans: options.includeInternalSpans ?? false,
      excludeSpanTypes: options.excludeSpanTypes ?? [SpanType.MODEL_CHUNK],
      redactSensitiveData: options.redactSensitiveData ?? true,
      maxStringLength: options.maxStringLength ?? 16_384,
    };

    this.storageExporter = new MatrixStorageObservabilityExporter({
      telemetry: options.telemetry,
    });

    if (this.options.enabled) {
      const processors: SpanOutputProcessor[] = [
        ...(options.spanOutputProcessors ?? []),
        new SensitiveDataSpanProcessor({
          redact: this.options.redactSensitiveData,
          maxStringLength: this.options.maxStringLength,
        }),
      ];
      const exporters: ObservabilityExporter[] = [
        this.storageExporter,
        ...(options.exporters ?? []),
      ];

      const defaultInstance = new MatrixObservabilityInstance({
        name: "default",
        serviceName: this.options.serviceName,
        sampling: this.options.sampling,
        includeInternalSpans: this.options.includeInternalSpans,
        excludeSpanTypes: this.options.excludeSpanTypes,
        exporters,
        spanOutputProcessors: processors,
      });
      this.registerInstance("default", defaultInstance, true);
    }
  }

  setMastraContext(options: { mastra: Mastra }): void {
    this.mastra = options.mastra;
    // Register Mastra's built-in `__batch-scoring-traces` internal workflow so
    // `scoreTraces({ scorerId, targets, mastra })` and Mastra Studio's
    // `/observability/traces/score` endpoint work seamlessly out of the box.
    const internalMastra = options.mastra as Mastra & {
      __hasInternalWorkflow?: (id: string) => boolean;
      __registerInternalWorkflow?: (workflow: unknown) => void;
    };
    if (
      internalMastra.__registerInternalWorkflow &&
      !internalMastra.__hasInternalWorkflow?.(scoreTracesWorkflow.id)
    ) {
      internalMastra.__registerInternalWorkflow(scoreTracesWorkflow);
    }

    const env = process.env.NODE_ENV ?? "development";
    for (const instance of this.instances.values()) {
      instance.__setMastraEnvironment?.(env);
      for (const exporter of instance.getExporters()) {
        exporter.init?.({
          mastra: options.mastra,
          config: instance.getConfig(),
        });
      }
    }
  }

  setLogger(options: { logger: IMastraLogger }): void {
    this.logger = options.logger;
    for (const instance of this.instances.values()) {
      instance.__setLogger(options.logger);
    }
  }

  getSelectedInstance(options: ConfigSelectorOptions): ObservabilityInstance | undefined {
    if (!this.options.enabled) return undefined;
    if (this.configSelector) {
      const selectedName = this.configSelector(options, this.instances);
      if (selectedName) {
        return this.instances.get(selectedName) ?? this.getDefaultInstance();
      }
    }
    return this.getDefaultInstance();
  }

  registerInstance(name: string, instance: ObservabilityInstance, isDefault = false): void {
    this.instances.set(name, instance);
    if (isDefault || !this.defaultInstanceName) {
      this.defaultInstanceName = name;
    }
    if (this.logger) {
      instance.__setLogger(this.logger);
    }
    if (this.mastra) {
      for (const exporter of instance.getExporters()) {
        exporter.init?.({
          mastra: this.mastra,
          config: instance.getConfig(),
        });
      }
    }
  }

  getInstance(name: string): ObservabilityInstance | undefined {
    return this.instances.get(name);
  }

  getDefaultInstance(): ObservabilityInstance | undefined {
    if (!this.defaultInstanceName) return undefined;
    return this.instances.get(this.defaultInstanceName);
  }

  listInstances(): ReadonlyMap<string, ObservabilityInstance> {
    return this.instances;
  }

  unregisterInstance(name: string): boolean {
    const deleted = this.instances.delete(name);
    if (deleted && this.defaultInstanceName === name) {
      this.defaultInstanceName = this.instances.keys().next().value;
    }
    return deleted;
  }

  hasInstance(name: string): boolean {
    return this.instances.has(name);
  }

  setConfigSelector(selector: ConfigSelector): void {
    this.configSelector = selector;
  }

  clear(): void {
    this.instances.clear();
    this.defaultInstanceName = undefined;
  }

  async flush(): Promise<void> {
    await Promise.allSettled([...this.instances.values()].map((i) => i.flush()));
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.instances.values()].map((i) => i.shutdown()));
  }

  async getRecordedTrace(args: { traceId: string }): Promise<RecordedTrace | null> {
    await this.flush();
    const storage = this.mastra?.getStorage();
    const obsStore = storage ? await storage.getStore("observability") : undefined;
    if (!obsStore) return null;

    const trace = await obsStore.getTrace({ traceId: args.traceId });
    if (!trace || trace.spans.length === 0) return null;

    const spanMap = new Map<string, AnyRecordedSpan>();
    const recordedSpans: AnyRecordedSpan[] = trace.spans.map((record) => {
      const spanObj = {
        id: record.spanId,
        traceId: record.traceId,
        parentSpanId: record.parentSpanId ?? undefined,
        name: record.name,
        type: record.spanType as SpanType,
        entityType: (record.entityType ?? undefined) as EntityType | undefined,
        entityId: record.entityId ?? undefined,
        entityName: record.entityName ?? undefined,
        startTime: new Date(record.startedAt),
        endTime: record.endedAt ? new Date(record.endedAt) : undefined,
        attributes: (record.attributes ?? undefined) as Record<string, unknown> | undefined,
        metadata: (record.metadata ?? undefined) as Record<string, unknown> | undefined,
        tags: record.tags ?? undefined,
        input: record.input ?? undefined,
        output: record.output ?? undefined,
        errorInfo: (record.error ?? undefined) as SpanErrorInfo | undefined,
        isEvent: Boolean(record.isEvent),
        isRootSpan: record.parentSpanId == null,
        links: (record.links ?? undefined) as SpanLink[] | undefined,
        children: [] as AnyRecordedSpan[],
        addScore: async (score: ScoreInput) => {
          await this.addScore({ traceId: record.traceId, spanId: record.spanId, score });
        },
        addFeedback: async (feedback: FeedbackInput) => {
          await this.addFeedback({ traceId: record.traceId, spanId: record.spanId, feedback });
        },
      } as unknown as AnyRecordedSpan;
      spanMap.set(record.spanId, spanObj);
      return spanObj;
    });

    for (const s of recordedSpans) {
      if (s.parentSpanId && spanMap.has(s.parentSpanId)) {
        (spanMap.get(s.parentSpanId)!.children as AnyRecordedSpan[]).push(s);
      }
    }

    const rootSpan =
      recordedSpans.find((s) => s.isRootSpan) ?? recordedSpans[0]!;

    return {
      traceId: trace.traceId,
      rootSpan,
      spans: recordedSpans,
      getSpan(spanId: string) {
        return spanMap.get(spanId) ?? null;
      },
      addScore: async (score: ScoreInput) => {
        await this.addScore({ traceId: trace.traceId, spanId: rootSpan.id, score });
      },
      addFeedback: async (feedback: FeedbackInput) => {
        await this.addFeedback({ traceId: trace.traceId, spanId: rootSpan.id, feedback });
      },
    };
  }

  async addScore(args: {
    traceId?: string;
    spanId?: string;
    correlationContext?: CorrelationContext;
    score: ScoreInput;
  }): Promise<void> {
    if (!args.traceId) return;
    await this.storageExporter.addScoreToTrace({
      traceId: args.traceId,
      spanId: args.spanId,
      score: typeof args.score.score === "number" ? args.score.score : 0,
      reason: args.score.reason,
      scorerName: args.score.scorerName ?? args.score.scorerId ?? "custom",
      metadata: args.score.metadata,
    });
  }

  async addFeedback(_args: {
    traceId?: string;
    spanId?: string;
    correlationContext?: CorrelationContext;
    feedback: FeedbackInput;
  }): Promise<void> {
    // Feedback persistence is optional; no-op when no feedback exporter is attached.
  }

  // -------------------------------------------------------------------------
  // High-level inspection & `scoreTraces` helpers for REST API & tests
  // -------------------------------------------------------------------------

  getStatus(): ObservabilityStatus {
    const exporters = new Set<string>();
    for (const instance of this.instances.values()) {
      for (const exporter of instance.getExporters()) {
        exporters.add(exporter.name);
      }
    }
    return {
      enabled: this.options.enabled,
      serviceName: this.options.serviceName,
      sampling: this.options.sampling.type,
      ...(this.options.sampling.type === SamplingStrategyType.RATIO
        ? { samplingRatio: this.options.sampling.probability }
        : {}),
      includeInternalSpans: this.options.includeInternalSpans,
      excludeSpanTypes: [...this.options.excludeSpanTypes],
      redactSensitiveData: this.options.redactSensitiveData,
      instances: [...this.instances.keys()],
      exporters: [...exporters],
      storageConnected: Boolean(this.mastra?.getStorage()),
      stats: this.storageExporter.getStats(),
    };
  }

  async listTraces(params?: {
    page?: number;
    perPage?: number;
    entityType?: EntityType;
    entityId?: string;
    entityName?: string;
    status?: "running" | "success" | "error";
    tags?: string[];
  }) {
    await this.flush();
    const storage = this.mastra?.getStorage();
    const obsStore = storage ? await storage.getStore("observability") : undefined;
    if (!obsStore) {
      return {
        pagination: { total: 0, page: 0, perPage: params?.perPage ?? 20, hasMore: false },
        spans: [],
      };
    }

    const statusEnum =
      params?.status === "success"
        ? TraceStatus.SUCCESS
        : params?.status === "error"
          ? TraceStatus.ERROR
          : params?.status === "running"
            ? TraceStatus.RUNNING
            : undefined;

    return obsStore.listTraces({
      pagination: {
        page: params?.page ?? 0,
        perPage: params?.perPage ?? 20,
      },
      filters: {
        ...(params?.entityType ? { entityType: params.entityType } : {}),
        ...(params?.entityId ? { entityId: params.entityId } : {}),
        ...(params?.entityName ? { entityName: params.entityName } : {}),
        ...(statusEnum ? { status: statusEnum } : {}),
        ...(params?.tags && params.tags.length > 0 ? { tags: params.tags } : {}),
      },
    });
  }

  async getTraceDetails(traceId: string) {
    await this.flush();
    const storage = this.mastra?.getStorage();
    const obsStore = storage ? await storage.getStore("observability") : undefined;
    if (!obsStore) return null;

    const trace = await obsStore.getTrace({ traceId });
    if (!trace) return null;

    const rootSpan = trace.spans.find((s) => s.parentSpanId == null) ?? trace.spans[0];
    const traceparent =
      rootSpan && isValidHexId(trace.traceId, 32) && isValidHexId(rootSpan.spanId, 16)
        ? formatTraceparent(trace.traceId, rootSpan.spanId, true)
        : undefined;

    const scoresStore = storage ? await storage.getStore("scores") : undefined;
    const scores =
      scoresStore && rootSpan
        ? (
            await scoresStore.listScoresBySpan({
              traceId,
              spanId: rootSpan.spanId,
              pagination: { page: 0, perPage: 50 },
            })
          ).scores
        : [];

    return {
      traceId: trace.traceId,
      traceparent,
      spanCount: trace.spans.length,
      spans: trace.spans.map((span) => ({
        ...span,
        describedInput: describeSpanInput(span),
        describedOutput: describeSpanOutput(span),
        describedError: describeSpanError(span),
      })),
      scores,
    };
  }

  async listScoresByTrace(traceId: string, spanId?: string) {
    await this.flush();
    const storage = this.mastra?.getStorage();
    if (!storage) return [];
    const scoresStore = await storage.getStore("scores");
    if (!scoresStore) return [];

    let resolvedSpanId = spanId;
    if (!resolvedSpanId) {
      const obsStore = await storage.getStore("observability");
      const trace = obsStore ? await obsStore.getTrace({ traceId }) : null;
      const rootSpan = trace?.spans.find((s) => s.parentSpanId == null) ?? trace?.spans[0];
      resolvedSpanId = rootSpan?.spanId;
    }
    if (!resolvedSpanId) return [];

    const result = await scoresStore.listScoresBySpan({
      traceId,
      spanId: resolvedSpanId,
      pagination: { page: 0, perPage: 100 },
    });
    return result.scores;
  }

  /**
   * Scores recorded traces using Mastra's native `@mastra/core/evals/scoreTraces` API:
   * - `mode: "batch"` (default) calls `scoreTraceBatch()` and returns structured per-target results.
   * - `mode: "workflow"` calls `scoreTraces({ scorerId, targets, mastra })` which runs
   *   Mastra's built-in `__batch-scoring-traces` workflow.
   */
  async scoreTraces(request: ScoreTracesApiRequest): Promise<ScoreTracesApiResult> {
    await this.flush();
    if (!this.mastra) {
      throw new Error("Observability is not attached to a Mastra instance");
    }
    const storage = this.mastra.getStorage();
    if (!storage) {
      throw new Error("Mastra storage is not configured for trace scoring");
    }

    const scorer = this.mastra.getScorerById(request.scorerId);
    if (!scorer) {
      throw new Error(`Scorer "${request.scorerId}" not found on Mastra instance`);
    }

    const mode = request.mode ?? "batch";
    if (mode === "workflow") {
      // `scoreTraces` dispatches to Mastra's evented `__batch-scoring-traces`
      // internal workflow, which requires local workflow workers to be started.
      await this.mastra.startWorkers();
      await scoreTraces({
        scorerId: request.scorerId,
        targets: request.targets.map((t) => ({
          traceId: t.traceId,
          ...(t.spanId ? { spanId: t.spanId } : {}),
        })),
        mastra: this.mastra,
      });
      return {
        mode: "workflow",
        scorerId: request.scorerId,
        targetCount: request.targets.length,
      };
    }

    const batchId = request.batchId ?? `trace-score-${randomUUID().slice(0, 8)}`;
    const batch = await scoreTraceBatch({
      storage,
      scorer,
      targets: request.targets,
      batchId,
      datasetId: request.datasetId,
      concurrency: request.concurrency ?? 3,
    });

    return {
      mode: "batch",
      scorerId: request.scorerId,
      batchId: batch.batchId,
      targetCount: request.targets.length,
      scoredCount: batch.scoredCount,
      notScorableCount: batch.notScorableCount,
      failedCount: batch.failedCount,
      results: batch.results.map((r: ScoreTraceBatchResult) => {
        if (!r.ok) {
          return {
            ok: false,
            index: r.index,
            traceId: r.traceId,
            ...(r.spanId ? { spanId: r.spanId } : {}),
            error: r.error.message,
          };
        }
        if ("notScorable" in r) {
          return {
            ok: true,
            index: r.index,
            traceId: r.traceId,
            ...(r.spanId ? { spanId: r.spanId } : {}),
            notScorable: r.notScorable,
          };
        }
        return {
          ok: true,
          index: r.index,
          traceId: r.traceId,
          spanId: r.spanId,
          score: r.score.score,
          reason: r.score.reason ?? undefined,
          scoreId: r.score.id,
        };
      }),
    };
  }

  /** Convenience helper for scoring a single trace/span via `scoreTrace()`. */
  async scoreSingleTrace(params: {
    scorerId: string;
    traceId: string;
    spanId?: string;
    batchId?: string;
  }) {
    await this.flush();
    if (!this.mastra) {
      throw new Error("Observability is not attached to a Mastra instance");
    }
    const storage = this.mastra.getStorage();
    if (!storage) {
      throw new Error("Mastra storage is not configured for trace scoring");
    }
    const scorer = this.mastra.getScorerById(params.scorerId);
    if (!scorer) {
      throw new Error(`Scorer "${params.scorerId}" not found on Mastra instance`);
    }
    return scoreTrace({
      storage,
      scorer,
      target: {
        traceId: params.traceId,
        ...(params.spanId ? { spanId: params.spanId } : {}),
      },
      batchId: params.batchId,
    });
  }
}

// ---------------------------------------------------------------------------
// Factory from CoreConfig
// ---------------------------------------------------------------------------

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

export function createMatrixObservability(deps: {
  config: CoreConfig;
  telemetry?: MatrixTelemetry;
  exporters?: ObservabilityExporter[];
  spanOutputProcessors?: SpanOutputProcessor[];
}): MatrixObservability {
  const excludeSpanTypes = deps.config.OBSERVABILITY_EXCLUDE_SPAN_TYPES.filter(
    (s): s is SpanType => VALID_SPAN_TYPES.has(s),
  );

  return new MatrixObservability({
    enabled: deps.config.OBSERVABILITY_ENABLED,
    serviceName: deps.config.OBSERVABILITY_SERVICE_NAME,
    sampling: resolveSamplingStrategy(deps.config),
    includeInternalSpans: deps.config.OBSERVABILITY_INCLUDE_INTERNAL_SPANS,
    excludeSpanTypes,
    redactSensitiveData: deps.config.OBSERVABILITY_REDACT_SENSITIVE_DATA,
    maxStringLength: deps.config.OBSERVABILITY_MAX_STRING_LENGTH,
    telemetry: deps.telemetry,
    exporters: deps.exporters,
    spanOutputProcessors: deps.spanOutputProcessors,
  });
}
