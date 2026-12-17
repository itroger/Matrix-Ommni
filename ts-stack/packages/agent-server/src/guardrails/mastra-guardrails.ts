import { TripWire } from "@mastra/core/agent";
import { type MastraDBMessage, MessageList } from "@mastra/core/agent/message-list";
import type { MastraModelConfig } from "@mastra/core/llm";
import { ConsoleLogger } from "@mastra/core/logger";
import {
  type InputProcessorOrWorkflow,
  type OutputProcessorOrWorkflow,
  type Processor,
  ProcessorRunner,
} from "@mastra/core/processors";
import type { ModelRouter } from "@matrix-agent/core-infra";
import { DEFAULT_MODEL_TIER } from "@matrix-agent/shared-types";
import {
  buildGuardrailInputProcessors,
  buildGuardrailOutputProcessors,
  describeActiveGuardrailProcessors,
  extractGuardrailMessageText,
} from "./guardrail-processors.ts";
import {
  type GuardrailBuildOptions,
  type GuardrailCheckParams,
  type GuardrailCheckResult,
  type GuardrailEvent,
  type GuardrailsStatus,
  type GuardrailTripwireInfo,
  type MatrixGuardrailsEngineDeps,
  type ResolvedGuardrailSettings,
  resolveGuardrailSettings,
} from "./guardrail-types.ts";

export type {
  GuardrailBuildOptions,
  GuardrailCheckParams,
  GuardrailCheckResult,
  GuardrailEvent,
  GuardrailInjectionStrategy,
  GuardrailModerationStrategy,
  GuardrailPiiStrategy,
  GuardrailProcessorSummary,
  GuardrailRegexStrategy,
  GuardrailScrubberStrategy,
  GuardrailsStatus,
  GuardrailTripwireInfo,
  MatrixGuardrailsEngineDeps,
} from "./guardrail-types.ts";

const MAX_GUARDRAIL_EVENTS = 100;

/**
 * Mastra Guardrails Engine powered by `@mastra/core/processors`.
 *
 * All processor construction is native Mastra (`guardrail-processors.ts`);
 * this class only resolves Matrix configuration/model routing, keeps a bounded
 * recent-event ring buffer for diagnostics, and dry-runs processors with
 * `ProcessorRunner` for the `/guardrails/check`-style capability.
 * Retained over direct processor construction because config persistence,
 * model fallback routing, and event reporting are Matrix business capabilities.
 */
export class MatrixGuardrailsEngine {
  private readonly settings: ResolvedGuardrailSettings;
  private readonly modelRouter?: ModelRouter;
  private readonly explicitGuardrailModel?: MastraModelConfig;
  private readonly events: GuardrailEvent[] = [];

  constructor(deps: MatrixGuardrailsEngineDeps = {}) {
    this.settings = resolveGuardrailSettings(deps);
    this.modelRouter = deps.modelRouter;
    this.explicitGuardrailModel = deps.guardrailModel;
  }

  isEnabled(): boolean {
    return this.settings.enabled;
  }

  getMaxProcessorRetries(): number {
    return this.settings.maxProcessorRetries;
  }

  private resolveGuardrailModel(override?: MastraModelConfig): MastraModelConfig | undefined {
    if (override) return override;
    if (this.explicitGuardrailModel) return this.explicitGuardrailModel;
    if (!this.modelRouter) return undefined;

    // Guardrail inference is implicit background work: always stay local
    // unless the caller injected an explicit guardrail model.
    const fastLocal = this.modelRouter.listLocalModels().find((m) => m.role === "fast");
    return this.modelRouter.resolve(DEFAULT_MODEL_TIER, "chat", fastLocal?.id).model;
  }

  buildInputProcessors(options: GuardrailBuildOptions = {}): InputProcessorOrWorkflow[] {
    return buildGuardrailInputProcessors(this.settings, options, (override) =>
      this.resolveGuardrailModel(override),
    );
  }

  buildOutputProcessors(options: GuardrailBuildOptions = {}): OutputProcessorOrWorkflow[] {
    return buildGuardrailOutputProcessors(this.settings, options, (override) =>
      this.resolveGuardrailModel(override),
    );
  }

  recordEvent(event: Omit<GuardrailEvent, "id" | "timestamp">): GuardrailEvent {
    const entry: GuardrailEvent = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...event,
    };
    this.events.unshift(entry);
    if (this.events.length > MAX_GUARDRAIL_EVENTS) {
      this.events.length = MAX_GUARDRAIL_EVENTS;
    }
    return entry;
  }

  listRecentEvents(limit = 30): GuardrailEvent[] {
    return this.events.slice(0, Math.max(1, Math.min(limit, MAX_GUARDRAIL_EVENTS)));
  }

  getStatus(): GuardrailsStatus {
    const active = describeActiveGuardrailProcessors(this.settings);
    let tripwires = 0;
    let redactions = 0;
    let warnings = 0;
    for (const ev of this.events) {
      if (ev.kind === "tripwire") tripwires++;
      else if (ev.kind === "redaction") redactions++;
      else if (ev.kind === "warning") warnings++;
    }

    return {
      enabled: this.settings.enabled,
      maxProcessorRetries: this.settings.maxProcessorRetries,
      config: {
        unicodeNormalize: this.settings.unicodeNormalize,
        inputRegexStrategy: this.settings.inputRegexStrategy,
        outputRegexStrategy: this.settings.outputRegexStrategy,
        regexPresets: [...this.settings.regexPresets],
        promptInjectionStrategy: this.settings.promptInjectionStrategy,
        moderationStrategy: this.settings.moderationStrategy,
        piiLlmStrategy: this.settings.piiLlmStrategy,
        systemPromptScrubberStrategy: this.settings.systemPromptScrubberStrategy,
        batchPartsSize: this.settings.batchPartsSize,
      },
      activeInputProcessors: active.input,
      activeOutputProcessors: active.output,
      stats: {
        totalEvents: this.events.length,
        tripwires,
        redactions,
        warnings,
      },
      recentEvents: this.listRecentEvents(20),
    };
  }

  /**
   * Dry-runs arbitrary input or output text through the configured Mastra
   * Input/Output Processors to test normalization, redaction, or blocking
   * without invoking an LLM chat turn.
   */
  async checkText(params: GuardrailCheckParams): Promise<GuardrailCheckResult> {
    const startedAt = Date.now();
    const buildOptions: GuardrailBuildOptions = {
      disableLLM: !params.includeLLM,
      ...(params.presets ? { presets: params.presets } : {}),
      ...(params.strategy && params.phase === "input"
        ? { inputRegexStrategy: params.strategy }
        : {}),
      ...(params.strategy && params.phase === "output"
        ? { outputRegexStrategy: params.strategy }
        : {}),
    };

    const processors =
      params.phase === "input"
        ? this.buildInputProcessors(buildOptions)
        : this.buildOutputProcessors(buildOptions);

    const messageList = new MessageList();
    const role = params.phase === "input" ? "user" : "assistant";
    messageList.add(
      {
        id: `guardrail-check-${crypto.randomUUID()}`,
        role,
        createdAt: new Date(),
        content: {
          format: 2,
          parts: [{ type: "text", text: params.text }],
        },
      } as MastraDBMessage,
      params.phase === "input" ? "input" : "response",
    );

    const processorsRun = processors.map((p) => (p as Processor).id ?? "unknown-processor");
    const runner = new ProcessorRunner({
      inputProcessors: params.phase === "input" ? (processors as InputProcessorOrWorkflow[]) : [],
      outputProcessors:
        params.phase === "output" ? (processors as OutputProcessorOrWorkflow[]) : [],
      logger: new ConsoleLogger({ name: "matrix-guardrails-dryrun", level: "error" }),
      agentName: "matrix-guardrails-dryrun",
    });

    let resultMessageList: MessageList;
    try {
      resultMessageList =
        params.phase === "input"
          ? await runner.runInputProcessors(messageList)
          : await runner.runOutputProcessors(messageList);
    } catch (err) {
      if (err instanceof TripWire) {
        const trippedProcessorId = err.processorId ?? processorsRun[0] ?? "guardrails";
        const retry = err.options?.retry;
        const metadata = err.options?.metadata;
        const tripwire: GuardrailTripwireInfo = {
          reason: err.message,
          processorId: trippedProcessorId,
          ...(retry !== undefined ? { retry } : {}),
          ...(metadata !== undefined ? { metadata } : {}),
        };
        this.recordEvent({
          phase: params.phase,
          kind: "tripwire",
          processorId: trippedProcessorId,
          sessionId: params.sessionId,
          reason: err.message,
          retry,
          metadata,
        });
        return {
          phase: params.phase,
          allowed: false,
          originalText: params.text,
          transformedText: extractGuardrailMessageText(messageList.get.all.db()[0]),
          modified: true,
          tripwire,
          processorsRun,
          durationMs: Date.now() - startedAt,
        };
      }
      throw err;
    }

    const currentMessages = resultMessageList.get.all.db();
    const transformedText = extractGuardrailMessageText(currentMessages[0]);
    const modified = transformedText !== params.text;

    if (modified) {
      this.recordEvent({
        phase: params.phase,
        kind: "redaction",
        processorId: processorsRun[processorsRun.length - 1] ?? "guardrails",
        sessionId: params.sessionId,
        reason: `Content transformed during ${params.phase} guardrail check`,
      });
    }

    return {
      phase: params.phase,
      allowed: true,
      originalText: params.text,
      transformedText,
      modified,
      processorsRun,
      durationMs: Date.now() - startedAt,
    };
  }
}
