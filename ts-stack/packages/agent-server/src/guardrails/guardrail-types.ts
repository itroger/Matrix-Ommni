import type { MastraModelConfig } from "@mastra/core/llm";
import type { RegexPreset, RegexRule } from "@mastra/core/processors";
import type { CoreConfig, ModelRouter } from "@matrix-agent/core-infra";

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
  customRules?: RegexRule[];
}

export interface ResolvedGuardrailSettings {
  enabled: boolean;
  unicodeNormalize: boolean;
  inputRegexStrategy: GuardrailRegexStrategy;
  outputRegexStrategy: GuardrailRegexStrategy;
  regexPresets: RegexPreset[];
  promptInjectionStrategy: GuardrailInjectionStrategy;
  moderationStrategy: GuardrailModerationStrategy;
  piiLlmStrategy: GuardrailPiiStrategy;
  systemPromptScrubberStrategy: GuardrailScrubberStrategy;
  batchPartsSize: number;
  maxProcessorRetries: number;
  customRules: RegexRule[];
}

export function resolveGuardrailSettings(
  deps: MatrixGuardrailsEngineDeps,
): ResolvedGuardrailSettings {
  const cfg = deps.config ?? {};
  return {
    enabled: cfg.GUARDRAILS_ENABLED ?? true,
    unicodeNormalize: cfg.GUARDRAILS_UNICODE_NORMALIZE ?? true,
    inputRegexStrategy: cfg.GUARDRAILS_INPUT_REGEX_STRATEGY ?? "redact",
    outputRegexStrategy: cfg.GUARDRAILS_OUTPUT_REGEX_STRATEGY ?? "redact",
    regexPresets:
      cfg.GUARDRAILS_REGEX_PRESETS && cfg.GUARDRAILS_REGEX_PRESETS.length > 0
        ? [...cfg.GUARDRAILS_REGEX_PRESETS]
        : ["secrets"],
    promptInjectionStrategy: cfg.GUARDRAILS_PROMPT_INJECTION_STRATEGY ?? "off",
    moderationStrategy: cfg.GUARDRAILS_MODERATION_STRATEGY ?? "off",
    piiLlmStrategy: cfg.GUARDRAILS_PII_LLM_STRATEGY ?? "off",
    systemPromptScrubberStrategy: cfg.GUARDRAILS_SYSTEM_PROMPT_SCRUBBER ?? "off",
    batchPartsSize: cfg.GUARDRAILS_BATCH_PARTS_SIZE ?? 0,
    maxProcessorRetries: cfg.GUARDRAILS_MAX_PROCESSOR_RETRIES ?? 1,
    customRules: deps.customRules ?? [],
  };
}
