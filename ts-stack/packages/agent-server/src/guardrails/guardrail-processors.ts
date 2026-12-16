import type { MastraDBMessage } from "@mastra/core/agent/message-list";
import type { MastraModelConfig } from "@mastra/core/llm";
import {
  BatchPartsProcessor,
  type InputProcessorOrWorkflow,
  ModerationProcessor,
  type OutputProcessorOrWorkflow,
  PIIDetector,
  PromptInjectionDetector,
  RegexFilterProcessor,
  type RegexPreset,
  type RegexRule,
  SystemPromptScrubber,
  UnicodeNormalizer,
} from "@mastra/core/processors";
import type {
  GuardrailBuildOptions,
  GuardrailProcessorSummary,
  ResolvedGuardrailSettings,
} from "./guardrail-types.ts";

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

export function extractGuardrailMessageText(message: MastraDBMessage | undefined): string {
  if (!message) return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (content && typeof content === "object") {
    if (typeof content.content === "string") return content.content;
    if (Array.isArray(content.parts)) {
      return content.parts
        .filter(
          (p): p is { type: "text"; text: string } =>
            p.type === "text" && typeof p.text === "string",
        )
        .map((p) => p.text)
        .join("");
    }
  }
  return "";
}

function resolveRegexRules(args: {
  settings: ResolvedGuardrailSettings;
  presets: RegexPreset[];
  customRules?: RegexRule[];
}): RegexRule[] {
  const extraSecretRules = args.presets.includes("secrets") ? DEFAULT_SECRET_RULES : [];
  return [...extraSecretRules, ...args.settings.customRules, ...(args.customRules ?? [])];
}

function buildRegexFilter(args: {
  settings: ResolvedGuardrailSettings;
  options: GuardrailBuildOptions;
  phase: "input" | "output";
}): RegexFilterProcessor | null {
  const strategy =
    args.phase === "input"
      ? (args.options.inputRegexStrategy ?? args.settings.inputRegexStrategy)
      : (args.options.outputRegexStrategy ?? args.settings.outputRegexStrategy);
  const presets = args.options.presets ?? args.settings.regexPresets;
  const rules = resolveRegexRules({
    settings: args.settings,
    presets,
    customRules: args.options.customRules,
  });
  if (strategy === "off" || (presets.length === 0 && rules.length === 0)) return null;
  return new RegexFilterProcessor({
    presets,
    ...(rules.length > 0 ? { rules } : {}),
    strategy,
    phase: args.phase,
  });
}

export function buildGuardrailInputProcessors(
  settings: ResolvedGuardrailSettings,
  options: GuardrailBuildOptions,
  resolveModel: (override?: MastraModelConfig) => MastraModelConfig | undefined,
): InputProcessorOrWorkflow[] {
  if (!settings.enabled) return [];
  const processors: InputProcessorOrWorkflow[] = [];

  if (settings.unicodeNormalize) {
    processors.push(
      new UnicodeNormalizer({
        stripControlChars: true,
        preserveEmojis: true,
        collapseWhitespace: false,
        trim: true,
      }),
    );
  }

  const regex = buildRegexFilter({ settings, options, phase: "input" });
  if (regex) processors.push(regex);

  if (!options.disableLLM) {
    const llmModel = resolveModel(options.model);
    if (llmModel) {
      if (settings.promptInjectionStrategy !== "off") {
        processors.push(
          new PromptInjectionDetector({
            model: llmModel,
            strategy: settings.promptInjectionStrategy,
            threshold: 0.75,
            errorStrategy: "warn",
            lastMessageOnly: true,
          }),
        );
      }
      if (settings.moderationStrategy !== "off") {
        processors.push(
          new ModerationProcessor({
            model: llmModel,
            strategy: settings.moderationStrategy,
            threshold: 0.7,
            errorStrategy: "warn",
            lastMessageOnly: true,
          }),
        );
      }
      if (settings.piiLlmStrategy !== "off") {
        processors.push(
          new PIIDetector({
            model: llmModel,
            strategy: settings.piiLlmStrategy,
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

export function buildGuardrailOutputProcessors(
  settings: ResolvedGuardrailSettings,
  options: GuardrailBuildOptions,
  resolveModel: (override?: MastraModelConfig) => MastraModelConfig | undefined,
): OutputProcessorOrWorkflow[] {
  if (!settings.enabled) return [];
  const processors: OutputProcessorOrWorkflow[] = [];

  const regex = buildRegexFilter({ settings, options, phase: "output" });
  if (regex) processors.push(regex);

  if (!options.disableLLM) {
    const llmModel = resolveModel(options.model);
    if (llmModel) {
      if (settings.systemPromptScrubberStrategy !== "off") {
        processors.push(
          new SystemPromptScrubber({
            model: llmModel,
            strategy: settings.systemPromptScrubberStrategy,
            redactionMethod: "placeholder",
            errorStrategy: "warn",
          }),
        );
      }
      if (settings.moderationStrategy !== "off") {
        processors.push(
          new ModerationProcessor({
            model: llmModel,
            strategy: settings.moderationStrategy,
            threshold: 0.7,
            errorStrategy: "warn",
          }),
        );
      }
    }
  }

  if (settings.batchPartsSize > 0) {
    processors.push(
      new BatchPartsProcessor({
        batchSize: settings.batchPartsSize,
        maxWaitTime: 50,
        emitOnNonText: true,
      }),
    );
  }

  return processors;
}

export function describeActiveGuardrailProcessors(settings: ResolvedGuardrailSettings): {
  input: GuardrailProcessorSummary[];
  output: GuardrailProcessorSummary[];
} {
  const input: GuardrailProcessorSummary[] = [];
  const output: GuardrailProcessorSummary[] = [];
  if (!settings.enabled) return { input, output };

  const hasRegex = settings.regexPresets.length > 0 || settings.customRules.length > 0;

  if (settings.unicodeNormalize) {
    input.push({
      id: "unicode-normalizer",
      name: "Unicode Normalizer",
      phase: "input",
      kind: "deterministic",
      strategy: "normalize",
    });
  }
  if (settings.inputRegexStrategy !== "off" && hasRegex) {
    input.push({
      id: "regex-filter",
      name: "Regex Filter (Input)",
      phase: "input",
      kind: "deterministic",
      strategy: settings.inputRegexStrategy,
    });
  }
  if (settings.promptInjectionStrategy !== "off") {
    input.push({
      id: "prompt-injection-detector",
      name: "Prompt Injection Detector",
      phase: "input",
      kind: "llm",
      strategy: settings.promptInjectionStrategy,
    });
  }
  if (settings.moderationStrategy !== "off") {
    input.push({
      id: "moderation",
      name: "Moderation Processor (Input)",
      phase: "input",
      kind: "llm",
      strategy: settings.moderationStrategy,
    });
  }
  if (settings.piiLlmStrategy !== "off") {
    input.push({
      id: "pii-detector",
      name: "PII Detector (LLM)",
      phase: "input",
      kind: "llm",
      strategy: settings.piiLlmStrategy,
    });
  }

  if (settings.outputRegexStrategy !== "off" && hasRegex) {
    output.push({
      id: "regex-filter",
      name: "Regex Filter (Output)",
      phase: "output",
      kind: "deterministic",
      strategy: settings.outputRegexStrategy,
    });
  }
  if (settings.systemPromptScrubberStrategy !== "off") {
    output.push({
      id: "system-prompt-scrubber",
      name: "System Prompt Scrubber",
      phase: "output",
      kind: "llm",
      strategy: settings.systemPromptScrubberStrategy,
    });
  }
  if (settings.moderationStrategy !== "off") {
    output.push({
      id: "moderation",
      name: "Moderation Processor (Output)",
      phase: "output",
      kind: "llm",
      strategy: settings.moderationStrategy,
    });
  }
  if (settings.batchPartsSize > 0) {
    output.push({
      id: "batch-parts",
      name: `Batch Parts (${settings.batchPartsSize})`,
      phase: "output",
      kind: "stream",
      strategy: `batchSize=${settings.batchPartsSize}`,
    });
  }

  return { input, output };
}
