import { TripWire } from "@mastra/core/agent";
import { MessageList, type MastraDBMessage } from "@mastra/core/agent/message-list";
import type { MastraModelConfig } from "@mastra/core/llm";
import {
  BatchPartsProcessor,
  ModerationProcessor,
  PIIDetector,
  PromptInjectionDetector,
  RegexFilterProcessor,
  SystemPromptScrubber,
  UnicodeNormalizer,
  type InputProcessorOrWorkflow,
  type OutputProcessorOrWorkflow,
  type Processor,
  type RegexPreset,
  type RegexRule,
} from "@mastra/core/processors";
import type { CoreConfig, ModelRouter } from "@matrix-agent/core-infra";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export type GuardrailRegexStrategy = "off" | "warn" | "redact" | "block";
export type GuardrailInjectionStrategy = "off" | "warn" | "block" | "filter" | "rewrite";
export type GuardrailModerationStrategy = "off" | "warn" | "block" | "filter";
export type GuardrailPiiStrategy = "off" | "warn" | "redact" | "block";
export type GuardrailScrubberStrategy = "off" | "warn" | "redact" | "block";

export interface GuardrailEvent {
  id: string;
  timestamp: string;
  phase: "input" | "output";
  kind: "tripwire" | "redaction" | "warning" | "check";
  processorId: string;
  sessionId?: string;
  reason?: string;
  retry?: boolean;
  metadata?: unknown;
}

export interface GuardrailProcessorSummary {
  id: string;
  name: string;
  phase: "input" | "output";
  kind: "deterministic" | "llm" | "stream";
  strategy?: string;
}

export interface GuardrailsStatus {
  enabled: boolean;
  maxProcessorRetries: number;
  config: {
    unicodeNormalize: boolean;
    inputRegexStrategy: GuardrailRegexStrategy;
    outputRegexStrategy: GuardrailRegexStrategy;
    regexPresets: RegexPreset[];
    promptInjectionStrategy: GuardrailInjectionStrategy;
    moderationStrategy: GuardrailModerationStrategy;
    piiLlmStrategy: GuardrailPiiStrategy;
    systemPromptScrubberStrategy: GuardrailScrubberStrategy;
    batchPartsSize: number;
  };
  activeInputProcessors: GuardrailProcessorSummary[];
  activeOutputProcessors: GuardrailProcessorSummary[];
  stats: {
    totalEvents: number;
    tripwires: number;
    redactions: number;
    warnings: number;
  };
  recentEvents: GuardrailEvent[];
}

export interface GuardrailBuildOptions {
  /** Model used by optional LLM-backed guardrail processors (PromptInjection/Moderation/PII/Scrubber). */
  model?: MastraModelConfig;
  /** Skip LLM-backed guardrail processors (e.g. for fast deterministic checks). */
  disableLLM?: boolean;
  /** Override configured RegexFilterProcessor presets for this call. */
  presets?: RegexPreset[];
  /** Extra custom regex rules for this call. */
  customRules?: RegexRule[];
  /** Override input regex strategy for this call. */
  inputRegexStrategy?: GuardrailRegexStrategy;
  /** Override output regex strategy for this call. */
  outputRegexStrategy?: GuardrailRegexStrategy;
}

export interface GuardrailCheckParams {
  phase: "input" | "output";
  text: string;
  presets?: RegexPreset[];
  strategy?: GuardrailRegexStrategy;
  includeLLM?: boolean;
  sessionId?: string;
}

export interface GuardrailTripwireInfo {
  reason: string;
  processorId: string;
  retry?: boolean;
  metadata?: unknown;
}

export interface GuardrailCheckResult {
  phase: "input" | "output";
  allowed: boolean;
  originalText: string;
  transformedText: string;
  modified: boolean;
  tripwire?: GuardrailTripwireInfo;
  processorsRun: string[];
  durationMs: number;
}

export interface MatrixGuardrailsEngineDeps {
  config?: Partial<
    Pick<
      CoreConfig,
      | "GUARDRAILS_ENABLED"
      | "GUARDRAILS_UNICODE_NORMALIZE"
      | "GUARDRAILS_INPUT_REGEX_STRATEGY"
      | "GUARDRAILS_OUTPUT_REGEX_STRATEGY"
      | "GUARDRAILS_REGEX_PRESETS"
      | "GUARDRAILS_PROMPT_INJECTION_STRATEGY"
      | "GUARDRAILS_MODERATION_STRATEGY"
      | "GUARDRAILS_PII_LLM_STRATEGY"
      | "GUARDRAILS_SYSTEM_PROMPT_SCRUBBER"
      | "GUARDRAILS_BATCH_PARTS_SIZE"
      | "GUARDRAILS_MAX_PROCESSOR_RETRIES"
    >
  >;
  modelRouter?: ModelRouter;
  guardrailModel?: MastraModelConfig;
  telemetry?: MatrixTelemetry;
  customRules?: RegexRule[];
}

const MAX_GUARDRAIL_EVENTS = 100;

/**
 * Extra secret-detection rules layered on top of `@mastra/core/processors`'s
 * built-in `"secrets"` preset (`api-key`, `bearer-token`, `aws-key`) so common
 * LLM & VCS tokens (`sk-...`, `ghp_...`, `gho_...`) are also protected.
 */
const DEFAULT_SECRET_RULES: RegexRule[] = [
  {
    name: "openai-key",
    pattern: /\bsk-(?:proj-)?[a-zA-Z0-9_-]{20,}\b/g,
    replacement: "[OPENAI_KEY]",
  },
  {
    name: "github-token",
    pattern: /\bgh[pousr]_[a-zA-Z0-9]{20,}\b/g,
    replacement: "[GITHUB_TOKEN]",
  },
];

/** Internal error thrown by dry-run `abort()` to simulate Mastra's TripWire halt. */
class DryRunTripwireError extends Error {
  readonly processorId: string;
  readonly retry?: boolean;
  readonly metadata?: unknown;

  constructor(processorId: string, reason: string, retry?: boolean, metadata?: unknown) {
    super(reason);
    this.name = "DryRunTripwireError";
    this.processorId = processorId;
    this.retry = retry;
    this.metadata = metadata;
  }
}

function extractMessageText(message: MastraDBMessage | undefined): string {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    if (typeof content.content === "string") return content.content;
    if (Array.isArray(content.parts)) {
      return content.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text)
        .join("");
    }
  }
  return "";
}

/**
 * Mastra Guardrails Engine powered by `@mastra/core/processors`:
 *
 * Input Processors (run before Memory & LLM):
 * - `UnicodeNormalizer`: strips invisible control characters & normalizes whitespace
 * - `RegexFilterProcessor` (phase: "input"): deterministic secrets/PII/URL redaction or blocking
 * - Optional LLM detectors: `PromptInjectionDetector`, `ModerationProcessor`, `PIIDetector`
 *
 * Output Processors (run on streamed chunks & final assistant output):
 * - `RegexFilterProcessor` (phase: "output"): scrubs leaked secrets/PII from streamed & final output
 * - Optional `SystemPromptScrubber`: prevents system prompt leakage
 * - Optional `ModerationProcessor` / `PIIDetector` on output
 * - Optional `BatchPartsProcessor`: batches small stream deltas
 */
export class MatrixGuardrailsEngine {
  private readonly enabled: boolean;
  private readonly unicodeNormalize: boolean;
  private readonly inputRegexStrategy: GuardrailRegexStrategy;
  private readonly outputRegexStrategy: GuardrailRegexStrategy;
  private readonly regexPresets: RegexPreset[];
  private readonly promptInjectionStrategy: GuardrailInjectionStrategy;
  private readonly moderationStrategy: GuardrailModerationStrategy;
  private readonly piiLlmStrategy: GuardrailPiiStrategy;
  private readonly systemPromptScrubberStrategy: GuardrailScrubberStrategy;
  private readonly batchPartsSize: number;
  private readonly maxProcessorRetries: number;
  private readonly modelRouter?: ModelRouter;
  private readonly explicitGuardrailModel?: MastraModelConfig;
  private readonly telemetry?: MatrixTelemetry;
  private readonly customRules: RegexRule[];
  private readonly events: GuardrailEvent[] = [];

  constructor(deps: MatrixGuardrailsEngineDeps = {}) {
    const cfg = deps.config ?? {};
    this.enabled = cfg.GUARDRAILS_ENABLED ?? true;
    this.unicodeNormalize = cfg.GUARDRAILS_UNICODE_NORMALIZE ?? true;
    this.inputRegexStrategy = cfg.GUARDRAILS_INPUT_REGEX_STRATEGY ?? "redact";
    this.outputRegexStrategy = cfg.GUARDRAILS_OUTPUT_REGEX_STRATEGY ?? "redact";
    this.regexPresets =
      cfg.GUARDRAILS_REGEX_PRESETS && cfg.GUARDRAILS_REGEX_PRESETS.length > 0
        ? [...cfg.GUARDRAILS_REGEX_PRESETS]
        : ["secrets"];
    this.promptInjectionStrategy = cfg.GUARDRAILS_PROMPT_INJECTION_STRATEGY ?? "off";
    this.moderationStrategy = cfg.GUARDRAILS_MODERATION_STRATEGY ?? "off";
    this.piiLlmStrategy = cfg.GUARDRAILS_PII_LLM_STRATEGY ?? "off";
    this.systemPromptScrubberStrategy = cfg.GUARDRAILS_SYSTEM_PROMPT_SCRUBBER ?? "off";
    this.batchPartsSize = cfg.GUARDRAILS_BATCH_PARTS_SIZE ?? 0;
    this.maxProcessorRetries = cfg.GUARDRAILS_MAX_PROCESSOR_RETRIES ?? 1;
    this.modelRouter = deps.modelRouter;
    this.explicitGuardrailModel = deps.guardrailModel;
    this.telemetry = deps.telemetry;
    this.customRules = deps.customRules ?? [];
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  getMaxProcessorRetries(): number {
    return this.maxProcessorRetries;
  }

  private resolveGuardrailModel(override?: MastraModelConfig): MastraModelConfig | undefined {
    if (override) return override;
    if (this.explicitGuardrailModel) return this.explicitGuardrailModel;
    if (!this.modelRouter) return undefined;

    const cloud = this.modelRouter.getCloudStatus();
    if (cloud.configured) {
      return this.modelRouter.resolve("cloud-fast", "chat").model;
    }
    const fastLocal = this.modelRouter.listLocalModels().find((m) => m.role === "fast");
    return this.modelRouter.resolve("local", "chat", fastLocal?.id).model;
  }

  /**
   * Builds the ordered Mastra Input Processor chain for an Agent turn.
   */
  buildInputProcessors(options: GuardrailBuildOptions = {}): InputProcessorOrWorkflow[] {
    if (!this.enabled) return [];

    const processors: InputProcessorOrWorkflow[] = [];

    if (this.unicodeNormalize) {
      processors.push(
        new UnicodeNormalizer({
          stripControlChars: true,
          preserveEmojis: true,
          collapseWhitespace: false,
          trim: true,
        }),
      );
    }

    const regexStrategy = options.inputRegexStrategy ?? this.inputRegexStrategy;
    const presets = options.presets ?? this.regexPresets;
    const extraSecretRules = presets.includes("secrets") ? DEFAULT_SECRET_RULES : [];
    const rules = [...extraSecretRules, ...this.customRules, ...(options.customRules ?? [])];
    if (regexStrategy !== "off" && (presets.length > 0 || rules.length > 0)) {
      processors.push(
        new RegexFilterProcessor({
          presets,
          ...(rules.length > 0 ? { rules } : {}),
          strategy: regexStrategy,
          phase: "input",
        }),
      );
    }

    if (!options.disableLLM) {
      const llmModel = this.resolveGuardrailModel(options.model);
      if (llmModel) {
        if (this.promptInjectionStrategy !== "off") {
          processors.push(
            new PromptInjectionDetector({
              model: llmModel,
              strategy: this.promptInjectionStrategy,
              threshold: 0.75,
              errorStrategy: "warn",
              lastMessageOnly: true,
            }),
          );
        }

        if (this.moderationStrategy !== "off") {
          processors.push(
            new ModerationProcessor({
              model: llmModel,
              strategy: this.moderationStrategy,
              threshold: 0.7,
              errorStrategy: "warn",
              lastMessageOnly: true,
            }),
          );
        }

        if (this.piiLlmStrategy !== "off") {
          processors.push(
            new PIIDetector({
              model: llmModel,
              strategy: this.piiLlmStrategy,
              redactionMethod: "placeholder",
              threshold: 0.65,
              errorStrategy: "warn",
              lastMessageOnly: true,
            }),
          );
        }
      }
    }

    return processors;
  }

  /**
   * Builds the ordered Mastra Output Processor chain for an Agent turn.
   */
  buildOutputProcessors(options: GuardrailBuildOptions = {}): OutputProcessorOrWorkflow[] {
    if (!this.enabled) return [];

    const processors: OutputProcessorOrWorkflow[] = [];

    const regexStrategy = options.outputRegexStrategy ?? this.outputRegexStrategy;
    const presets = options.presets ?? this.regexPresets;
    const extraSecretRules = presets.includes("secrets") ? DEFAULT_SECRET_RULES : [];
    const rules = [...extraSecretRules, ...this.customRules, ...(options.customRules ?? [])];
    if (regexStrategy !== "off" && (presets.length > 0 || rules.length > 0)) {
      processors.push(
        new RegexFilterProcessor({
          presets,
          ...(rules.length > 0 ? { rules } : {}),
          strategy: regexStrategy,
          phase: "output",
        }),
      );
    }

    if (!options.disableLLM) {
      const llmModel = this.resolveGuardrailModel(options.model);
      if (llmModel) {
        if (this.systemPromptScrubberStrategy !== "off") {
          processors.push(
            new SystemPromptScrubber({
              model: llmModel,
              strategy: this.systemPromptScrubberStrategy,
              redactionMethod: "placeholder",
              errorStrategy: "warn",
            }),
          );
        }

        if (this.moderationStrategy !== "off") {
          processors.push(
            new ModerationProcessor({
              model: llmModel,
              strategy: this.moderationStrategy,
              threshold: 0.7,
              errorStrategy: "warn",
            }),
          );
        }
      }
    }

    if (this.batchPartsSize > 0) {
      processors.push(
        new BatchPartsProcessor({
          batchSize: this.batchPartsSize,
          maxWaitTime: 50,
          emitOnNonText: true,
        }),
      );
    }

    return processors;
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
    const activeInputProcessors: GuardrailProcessorSummary[] = [];
    const activeOutputProcessors: GuardrailProcessorSummary[] = [];

    if (this.enabled) {
      if (this.unicodeNormalize) {
        activeInputProcessors.push({
          id: "unicode-normalizer",
          name: "Unicode Normalizer",
          phase: "input",
          kind: "deterministic",
          strategy: "normalize",
        });
      }
      if (this.inputRegexStrategy !== "off" && (this.regexPresets.length > 0 || this.customRules.length > 0)) {
        activeInputProcessors.push({
          id: "regex-filter",
          name: "Regex Filter (Input)",
          phase: "input",
          kind: "deterministic",
          strategy: this.inputRegexStrategy,
        });
      }
      if (this.promptInjectionStrategy !== "off") {
        activeInputProcessors.push({
          id: "prompt-injection-detector",
          name: "Prompt Injection Detector",
          phase: "input",
          kind: "llm",
          strategy: this.promptInjectionStrategy,
        });
      }
      if (this.moderationStrategy !== "off") {
        activeInputProcessors.push({
          id: "moderation",
          name: "Moderation Processor (Input)",
          phase: "input",
          kind: "llm",
          strategy: this.moderationStrategy,
        });
      }
      if (this.piiLlmStrategy !== "off") {
        activeInputProcessors.push({
          id: "pii-detector",
          name: "PII Detector (LLM)",
          phase: "input",
          kind: "llm",
          strategy: this.piiLlmStrategy,
        });
      }

      if (this.outputRegexStrategy !== "off" && (this.regexPresets.length > 0 || this.customRules.length > 0)) {
        activeOutputProcessors.push({
          id: "regex-filter",
          name: "Regex Filter (Output)",
          phase: "output",
          kind: "deterministic",
          strategy: this.outputRegexStrategy,
        });
      }
      if (this.systemPromptScrubberStrategy !== "off") {
        activeOutputProcessors.push({
          id: "system-prompt-scrubber",
          name: "System Prompt Scrubber",
          phase: "output",
          kind: "llm",
          strategy: this.systemPromptScrubberStrategy,
        });
      }
      if (this.moderationStrategy !== "off") {
        activeOutputProcessors.push({
          id: "moderation",
          name: "Moderation Processor (Output)",
          phase: "output",
          kind: "llm",
          strategy: this.moderationStrategy,
        });
      }
      if (this.batchPartsSize > 0) {
        activeOutputProcessors.push({
          id: "batch-parts",
          name: `Batch Parts (${this.batchPartsSize})`,
          phase: "output",
          kind: "stream",
          strategy: `batchSize=${this.batchPartsSize}`,
        });
      }
    }

    let tripwires = 0;
    let redactions = 0;
    let warnings = 0;
    for (const ev of this.events) {
      if (ev.kind === "tripwire") tripwires++;
      else if (ev.kind === "redaction") redactions++;
      else if (ev.kind === "warning") warnings++;
    }

    return {
      enabled: this.enabled,
      maxProcessorRetries: this.maxProcessorRetries,
      config: {
        unicodeNormalize: this.unicodeNormalize,
        inputRegexStrategy: this.inputRegexStrategy,
        outputRegexStrategy: this.outputRegexStrategy,
        regexPresets: [...this.regexPresets],
        promptInjectionStrategy: this.promptInjectionStrategy,
        moderationStrategy: this.moderationStrategy,
        piiLlmStrategy: this.piiLlmStrategy,
        systemPromptScrubberStrategy: this.systemPromptScrubberStrategy,
        batchPartsSize: this.batchPartsSize,
      },
      activeInputProcessors,
      activeOutputProcessors,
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
    const runCheck = async (): Promise<GuardrailCheckResult> => {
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

      let currentMessages: MastraDBMessage[] = messageList.get.all.db();
      const processorsRun: string[] = [];

      for (const proc of processors) {
        const processor = proc as Processor;
        const processorId = processor.id ?? "unknown-processor";
        const abort = (reason?: string, opts?: { retry?: boolean; metadata?: unknown }): never => {
          throw new DryRunTripwireError(
            processorId,
            reason ?? `Blocked by guardrail processor "${processorId}"`,
            opts?.retry,
            opts?.metadata,
          );
        };

        try {
          if (params.phase === "input" && typeof processor.processInput === "function") {
            processorsRun.push(processorId);
            const result = await processor.processInput({
              messages: currentMessages,
              messageList,
              systemMessages: [],
              abort,
              retryCount: 0,
              state: {},
            });
            if (Array.isArray(result)) {
              currentMessages = result;
            } else if (
              result &&
              typeof result === "object" &&
              "messages" in result &&
              Array.isArray((result as { messages?: unknown }).messages)
            ) {
              currentMessages = (result as { messages: MastraDBMessage[] }).messages;
            } else {
              currentMessages = messageList.get.all.db();
            }
          } else if (
            params.phase === "output" &&
            typeof processor.processOutputResult === "function"
          ) {
            processorsRun.push(processorId);
            const result = await processor.processOutputResult({
              messages: currentMessages,
              messageList,
              abort,
              retryCount: 0,
              state: {},
            } as Parameters<NonNullable<Processor["processOutputResult"]>>[0]);
            if (Array.isArray(result)) {
              currentMessages = result;
            } else {
              currentMessages = messageList.get.all.db();
            }
          }
        } catch (err) {
          if (err instanceof DryRunTripwireError || err instanceof TripWire) {
            const trippedProcessorId =
              err instanceof DryRunTripwireError
                ? err.processorId
                : (err.processorId ?? processorId);
            const retry = err instanceof DryRunTripwireError ? err.retry : err.options?.retry;
            const metadata =
              err instanceof DryRunTripwireError ? err.metadata : err.options?.metadata;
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
              transformedText: extractMessageText(currentMessages[0]),
              modified: true,
              tripwire,
              processorsRun,
              durationMs: Date.now() - startedAt,
            };
          }
          throw err;
        }
      }

      const transformedText = extractMessageText(currentMessages[0]);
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
    };

    if (this.telemetry) {
      return this.telemetry.withSpan(
        "mastra.guardrails.check",
        { phase: params.phase, textLength: params.text.length },
        runCheck,
      );
    }
    return runCheck();
  }
}
