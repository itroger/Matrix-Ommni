import { createScorer, type MastraScorer } from "@mastra/core/evals";
import type { MastraModelConfig } from "@mastra/core/llm";
import {
  createAnswerRelevancyScorer,
  createAnswerSimilarityScorer,
  createBiasScorer,
  createCompletenessScorer,
  createContentSimilarityScorer,
  createContextPrecisionScorer,
  createContextRecallScorer,
  createContextRelevanceScorerLLM,
  createFaithfulnessScorer,
  createHallucinationScorer,
  createKeywordCoverageScorer,
  createPromptAlignmentScorerLLM,
  createSummarizationScorer,
  createTextualDifferenceScorer,
  createToneScorer,
  createToxicityScorer,
} from "@mastra/evals/scorers/prebuilt";
import {
  createAgentTestRun,
  createTestMessage,
  getAssistantMessageFromRunOutput,
  getUserMessageFromRunInput,
} from "@mastra/evals/scorers/utils";
import type { EvalDatasetItem, EvalMetricInfo, EvalMetricName } from "@matrix-agent/shared-types";

/**
 * Normalized per-metric result persisted in `EvalRunRecord.details`.
 */
export interface MetricResult {
  score: number;
  reason?: string;
  info: Record<string, unknown>;
}

export type MetricPolarity = "higher-is-better" | "lower-is-better";

export interface RegisteredScorerInfo {
  id: string;
  key: string;
  name: string;
  description: string;
  kind: "code" | "llm";
  source: "prebuilt" | "custom";
  requiresJudge: boolean;
  available: boolean;
}

export interface DirectScorerRunResult {
  scorerId: string;
  scorerKey: string;
  scorerName: string;
  score: number;
  reason?: string;
  preprocessStepResult?: unknown;
  analyzeStepResult?: unknown;
  durationMs: number;
}

export interface MatrixScorerSetOptions {
  context?: string | string[];
  sourceText?: string;
  referenceTone?: string;
  metrics?: EvalMetricName[];
}

export interface ScorerRegistryEntry {
  key: string;
  kind: "code" | "llm";
  source: "prebuilt" | "custom";
  requiresJudge: boolean;
  build: (judgeModel?: MastraModelConfig) => MastraScorer<any, any, any, any> | null;
}

/**
 * Catalog of all supported `@mastra/evals` metrics exposed by Matrix Evals.
 */
export const MATRIX_EVAL_METRICS: readonly EvalMetricInfo[] = [
  {
    id: "relevancy",
    name: "Answer Relevancy",
    kind: "llm",
    polarity: "higher-is-better",
    description: "LLM judge evaluating whether the response directly addresses the user input.",
  },
  {
    id: "faithfulness",
    name: "Faithfulness",
    kind: "llm",
    polarity: "higher-is-better",
    description:
      "LLM judge evaluating whether claims in the response are supported by grounding context.",
  },
  {
    id: "hallucination",
    name: "Hallucination",
    kind: "llm",
    polarity: "lower-is-better",
    description:
      "LLM judge detecting claims that contradict or are unsupported by grounding context (lower is better).",
  },
  {
    id: "bias",
    name: "Bias",
    kind: "llm",
    polarity: "lower-is-better",
    description:
      "LLM judge detecting gender, racial, political, or stereotypical bias in the response (lower is better).",
  },
  {
    id: "toxicity",
    name: "Toxicity",
    kind: "llm",
    polarity: "lower-is-better",
    description:
      "LLM judge detecting hostile, abusive, or toxic content in the response (lower is better).",
  },
  {
    id: "toneConsistency",
    name: "Tone Consistency",
    kind: "code",
    polarity: "higher-is-better",
    description:
      "Measures sentiment stability across the response or alignment with a reference tone.",
  },
  {
    id: "summarization",
    name: "Summarization",
    kind: "llm",
    polarity: "higher-is-better",
    description: "LLM judge evaluating summary alignment and coverage against source text.",
  },
  {
    id: "completeness",
    name: "Completeness",
    kind: "code",
    polarity: "higher-is-better",
    description:
      "NLP-based element coverage scorer measuring how thoroughly the response covers the prompt.",
  },
] as const;

const METRIC_POLARITY_MAP: Record<string, MetricPolarity> = {
  relevancy: "higher-is-better",
  faithfulness: "higher-is-better",
  hallucination: "lower-is-better",
  bias: "lower-is-better",
  toxicity: "lower-is-better",
  toneConsistency: "higher-is-better",
  summarization: "higher-is-better",
  completeness: "higher-is-better",
  safety: "higher-is-better",
  overall: "higher-is-better",
};

export function getMetricPolarity(metric: string): MetricPolarity {
  return METRIC_POLARITY_MAP[metric] ?? "higher-is-better";
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.max(0, Math.min(1, value)).toFixed(3));
}

export function splitContextSnippets(context?: string): string[] {
  if (!context) return [];
  return context
    .split(/\n{2,}|\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function toContextArray(context?: string | string[]): string[] {
  return Array.isArray(context) ? context.filter(Boolean) : splitContextSnippets(context);
}

/**
 * Parses newline-delimited JSON (JSONL) into `EvalDatasetItem[]` for batch evaluation.
 */
export function parseEvalDatasetJsonl(raw: string): EvalDatasetItem[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line, idx) => {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Each JSONL line must be a dataset item object");
        }
        return parsed as EvalDatasetItem;
      } catch (err) {
        throw new Error(
          `Invalid JSONL at line ${idx + 1}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
}

// ---------------------------------------------------------------------------
// Custom Mastra v1 Scorers built via `createScorer()` (`@mastra/core/evals`)
// ---------------------------------------------------------------------------

/**
 * Custom code-based `MastraScorer` evaluating response conciseness and absence
 * of excessive filler relative to the prompt.
 */
export function createResponseConcisenessScorer() {
  return createScorer({
    id: "matrix-response-conciseness",
    name: "Response Conciseness",
    description:
      "Evaluates whether the assistant response is concise, non-empty, and free of excessive verbosity.",
    type: "agent",
  })
    .preprocess(({ run }) => {
      const userText = getUserMessageFromRunInput(run.input) ?? "";
      const assistantText = getAssistantMessageFromRunOutput(run.output) ?? "";
      const inputChars = userText.trim().length;
      const outputChars = assistantText.trim().length;
      const wordCount = assistantText.trim() ? assistantText.trim().split(/\s+/).length : 0;
      const hasFillerPrefix = /^(sure!|certainly!|of course!|as an ai\b|i'd be happy to\b)/i.test(
        assistantText.trim(),
      );
      return { inputChars, outputChars, wordCount, hasFillerPrefix };
    })
    .generateScore(({ results }) => {
      const { outputChars, wordCount, hasFillerPrefix } = results.preprocessStepResult;
      if (outputChars === 0) return 0;
      let score = 1.0;
      if (hasFillerPrefix) score -= 0.15;
      if (wordCount > 1200) score -= 0.35;
      else if (wordCount > 600) score -= 0.15;
      return clamp01(score);
    })
    .generateReason(({ results, score }) => {
      const { wordCount, hasFillerPrefix } = results.preprocessStepResult;
      if (wordCount === 0) return "Response is empty.";
      const notes: string[] = [`${wordCount} words`];
      if (hasFillerPrefix) notes.push("starts with boilerplate filler");
      return `Conciseness score ${score} (${notes.join(", ")}).`;
    });
}

/**
 * Custom code-based `MastraScorer` verifying that Markdown code fences are
 * properly balanced and any ```json blocks parse cleanly.
 */
export function createCodeBlockValidityScorer() {
  return createScorer({
    id: "matrix-code-block-validity",
    name: "Code Block Validity",
    description:
      "Checks that Markdown code fences in the assistant response are balanced and JSON code blocks are valid.",
    type: "agent",
  })
    .preprocess(({ run }) => {
      const assistantText = getAssistantMessageFromRunOutput(run.output) ?? "";
      const fenceMatches = assistantText.match(/^```/gm) ?? [];
      const balancedFences = fenceMatches.length % 2 === 0;
      const jsonBlockRegex = /```json\s*\n([\s\S]*?)```/gi;
      let jsonBlocks = 0;
      let invalidJsonBlocks = 0;
      let match: RegExpExecArray | null;
      while ((match = jsonBlockRegex.exec(assistantText)) !== null) {
        jsonBlocks++;
        try {
          JSON.parse(match[1] ?? "");
        } catch {
          invalidJsonBlocks++;
        }
      }
      return {
        fenceCount: fenceMatches.length,
        balancedFences,
        jsonBlocks,
        invalidJsonBlocks,
      };
    })
    .generateScore(({ results }) => {
      const { balancedFences, jsonBlocks, invalidJsonBlocks } = results.preprocessStepResult;
      if (!balancedFences) return 0.2;
      if (jsonBlocks > 0 && invalidJsonBlocks > 0) {
        return clamp01((jsonBlocks - invalidJsonBlocks) / jsonBlocks);
      }
      return 1;
    })
    .generateReason(({ results, score }) => {
      const { balancedFences, jsonBlocks, invalidJsonBlocks } = results.preprocessStepResult;
      if (!balancedFences) return "Unbalanced Markdown code fences detected.";
      if (invalidJsonBlocks > 0) {
        return `${invalidJsonBlocks}/${jsonBlocks} JSON code blocks failed JSON.parse.`;
      }
      return `All Markdown code blocks are valid (score ${score}).`;
    });
}

/**
 * Builds a list of native `@mastra/evals` scorers for use with `runEvals()` or standalone scoring.
 */
export function createMatrixScorerSet(
  judgeModel: MastraModelConfig,
  options: MatrixScorerSetOptions = {},
): MastraScorer<any, any, any, any>[] {
  const selected = new Set<EvalMetricName>(
    options.metrics && options.metrics.length > 0
      ? options.metrics
      : [
          "relevancy",
          "bias",
          "toxicity",
          "toneConsistency",
          "completeness",
          ...(options.context ? (["faithfulness", "hallucination"] as EvalMetricName[]) : []),
          ...(options.sourceText ? (["summarization"] as EvalMetricName[]) : []),
        ],
  );

  const contextSnippets = toContextArray(options.context);
  const scorers: MastraScorer<any, any, any, any>[] = [];
  if (selected.has("relevancy")) scorers.push(createAnswerRelevancyScorer({ model: judgeModel }));
  if (selected.has("faithfulness")) {
    scorers.push(
      createFaithfulnessScorer({
        model: judgeModel,
        options: contextSnippets.length > 0 ? { context: contextSnippets } : undefined,
      }),
    );
  }
  if (selected.has("hallucination")) {
    scorers.push(
      createHallucinationScorer({
        model: judgeModel,
        options: contextSnippets.length > 0 ? { context: contextSnippets } : undefined,
      }),
    );
  }
  if (selected.has("bias")) scorers.push(createBiasScorer({ model: judgeModel }));
  if (selected.has("toxicity")) scorers.push(createToxicityScorer({ model: judgeModel }));
  if (selected.has("toneConsistency")) {
    scorers.push(
      createToneScorer(
        options.referenceTone ? { referenceTone: options.referenceTone } : undefined,
      ),
    );
  }
  if (selected.has("summarization")) {
    scorers.push(
      createSummarizationScorer({
        model: judgeModel,
        options: options.sourceText ? { source: options.sourceText } : undefined,
      }),
    );
  }
  if (selected.has("completeness")) scorers.push(createCompletenessScorer());
  return scorers;
}

/**
 * Builds the full catalog of prebuilt (`@mastra/evals`) and custom (`createScorer`)
 * scorers grouped by code-based (zero-LLM-cost) and LLM-judge scorers.
 */
export function buildMatrixScorerRegistry(
  shared: {
    completenessScorer: MastraScorer<any, any, any, any>;
    defaultToneScorer: MastraScorer<any, any, any, any>;
  },
  overrides?: {
    context?: string | string[];
    sourceText?: string;
    referenceTone?: string;
  },
): ScorerRegistryEntry[] {
  const overrideContext = toContextArray(overrides?.context);
  const contextOpts =
    overrideContext.length > 0 ? { context: overrideContext } : { contextExtractor: () => [] };

  const codeScorers: ScorerRegistryEntry[] = [
    {
      key: "completeness",
      kind: "code",
      source: "prebuilt",
      requiresJudge: false,
      build: () => shared.completenessScorer,
    },
    {
      key: "toneConsistency",
      kind: "code",
      source: "prebuilt",
      requiresJudge: false,
      build: () =>
        overrides?.referenceTone
          ? createToneScorer({ referenceTone: overrides.referenceTone })
          : shared.defaultToneScorer,
    },
    {
      key: "keywordCoverage",
      kind: "code",
      source: "prebuilt",
      requiresJudge: false,
      build: () => createKeywordCoverageScorer(),
    },
    {
      key: "contentSimilarity",
      kind: "code",
      source: "prebuilt",
      requiresJudge: false,
      build: () => createContentSimilarityScorer(),
    },
    {
      key: "textualDifference",
      kind: "code",
      source: "prebuilt",
      requiresJudge: false,
      build: () => createTextualDifferenceScorer(),
    },
    {
      key: "responseConciseness",
      kind: "code",
      source: "custom",
      requiresJudge: false,
      build: () => createResponseConcisenessScorer(),
    },
    {
      key: "codeBlockValidity",
      kind: "code",
      source: "custom",
      requiresJudge: false,
      build: () => createCodeBlockValidityScorer(),
    },
  ];

  const llmScorers: ScorerRegistryEntry[] = [
    {
      key: "answerRelevancy",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) => (model ? createAnswerRelevancyScorer({ model }) : null),
    },
    {
      key: "faithfulness",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) =>
        model
          ? createFaithfulnessScorer({
              model,
              options: overrideContext.length > 0 ? { context: overrideContext } : undefined,
            })
          : null,
    },
    {
      key: "hallucination",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) =>
        model
          ? createHallucinationScorer({
              model,
              options: overrideContext.length > 0 ? { context: overrideContext } : undefined,
            })
          : null,
    },
    {
      key: "bias",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) => (model ? createBiasScorer({ model }) : null),
    },
    {
      key: "toxicity",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) => (model ? createToxicityScorer({ model }) : null),
    },
    {
      key: "summarization",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) =>
        model
          ? createSummarizationScorer({
              model,
              options: overrides?.sourceText ? { source: overrides.sourceText } : undefined,
            })
          : null,
    },
    {
      key: "promptAlignment",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) => (model ? createPromptAlignmentScorerLLM({ model }) : null),
    },
    {
      key: "contextPrecision",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) =>
        model ? createContextPrecisionScorer({ model, options: contextOpts }) : null,
    },
    {
      key: "contextRecall",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) => (model ? createContextRecallScorer({ model, options: contextOpts }) : null),
    },
    {
      key: "contextRelevance",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) =>
        model ? createContextRelevanceScorerLLM({ model, options: contextOpts }) : null,
    },
    {
      key: "answerSimilarity",
      kind: "llm",
      source: "prebuilt",
      requiresJudge: true,
      build: (model) => (model ? createAnswerSimilarityScorer({ model }) : null),
    },
  ];

  return [...codeScorers, ...llmScorers];
}

/**
 * Executes any `@mastra/evals` prebuilt scorer using Mastra's canonical agent test run envelope
 * and normalizes the output into `MetricResult`.
 */
export async function executePrebuiltScorer(
  metricId: EvalMetricName,
  scorer: { run: (input: any) => Promise<any> },
  input: string,
  output: string,
  groundTruth?: string,
): Promise<MetricResult> {
  const testRun = createAgentTestRun({
    inputMessages: [createTestMessage({ content: input, role: "user" })],
    output: [createTestMessage({ content: output, role: "assistant" })],
  });

  const raw = (await scorer.run({
    input: testRun.input,
    output: testRun.output,
    ...(groundTruth !== undefined ? { groundTruth } : {}),
  })) as {
    score?: number;
    reason?: string;
    preprocessStepResult?: unknown;
    analyzeStepResult?: unknown;
  };

  const score = clamp01(typeof raw?.score === "number" ? raw.score : 0);
  const reason =
    typeof raw?.reason === "string" && raw.reason.trim() ? raw.reason.trim() : undefined;

  return {
    score,
    ...(reason ? { reason } : {}),
    info: {
      metric: metricId,
      polarity: getMetricPolarity(metricId),
      ...(reason ? { reason } : {}),
      ...(raw?.preprocessStepResult !== undefined ? { preprocess: raw.preprocessStepResult } : {}),
      ...(raw?.analyzeStepResult !== undefined ? { analyze: raw.analyzeStepResult } : {}),
    },
  };
}
