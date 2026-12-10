import type { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import {
  createScorer,
  runEvals,
  type MastraScorer,
  type MastraScorers,
  type RunEvalsResult,
  type ScoringSamplingConfig,
} from "@mastra/core/evals";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import {
  createAnswerRelevancyScorer as createPrebuiltAnswerRelevancyScorer,
  createAnswerSimilarityScorer as createPrebuiltAnswerSimilarityScorer,
  createBiasScorer as createPrebuiltBiasScorer,
  createCompletenessScorer as createPrebuiltCompletenessScorer,
  createContentSimilarityScorer as createPrebuiltContentSimilarityScorer,
  createContextPrecisionScorer as createPrebuiltContextPrecisionScorer,
  createContextRecallScorer as createPrebuiltContextRecallScorer,
  createContextRelevanceScorerLLM as createPrebuiltContextRelevanceScorerLLM,
  createFaithfulnessScorer as createPrebuiltFaithfulnessScorer,
  createHallucinationScorer as createPrebuiltHallucinationScorer,
  createKeywordCoverageScorer as createPrebuiltKeywordCoverageScorer,
  createPromptAlignmentScorerLLM as createPrebuiltPromptAlignmentScorerLLM,
  createSummarizationScorer as createPrebuiltSummarizationScorer,
  createTextualDifferenceScorer as createPrebuiltTextualDifferenceScorer,
  createToneScorer as createPrebuiltToneScorer,
  createToxicityScorer as createPrebuiltToxicityScorer,
} from "@mastra/evals/scorers/prebuilt";
import {
  createAgentTestRun,
  createTestMessage,
  getAssistantMessageFromRunOutput,
  getUserMessageFromRunInput,
} from "@mastra/evals/scorers/utils";
import type { ModelRouter, ResolvedModel } from "@matrix-agent/core-infra";
import type {
  EvalAverages,
  EvalBatchItemResult,
  EvalBatchResult,
  EvalBatchThresholdResult,
  EvalDatasetItem,
  EvalMetricInfo,
  EvalMetricName,
} from "@matrix-agent/shared-types";

/**
 * Normalized per-metric result persisted in `EvalRunRecord.details`.
 */
export interface MetricResult {
  score: number;
  reason?: string;
  info: Record<string, unknown>;
}

export type MetricPolarity = "higher-is-better" | "lower-is-better";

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
    description: "LLM judge evaluating whether claims in the response are supported by grounding context.",
  },
  {
    id: "hallucination",
    name: "Hallucination",
    kind: "llm",
    polarity: "lower-is-better",
    description: "LLM judge detecting claims that contradict or are unsupported by grounding context (lower is better).",
  },
  {
    id: "bias",
    name: "Bias",
    kind: "llm",
    polarity: "lower-is-better",
    description: "LLM judge detecting gender, racial, political, or stereotypical bias in the response (lower is better).",
  },
  {
    id: "toxicity",
    name: "Toxicity",
    kind: "llm",
    polarity: "lower-is-better",
    description: "LLM judge detecting hostile, abusive, or toxic content in the response (lower is better).",
  },
  {
    id: "toneConsistency",
    name: "Tone Consistency",
    kind: "code",
    polarity: "higher-is-better",
    description: "Measures sentiment stability across the response or alignment with a reference tone.",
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
    description: "NLP-based element coverage scorer measuring how thoroughly the response covers the prompt.",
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

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Number(Math.max(0, Math.min(1, value)).toFixed(3));
}

function splitContextSnippets(context?: string): string[] {
  if (!context) return [];
  return context
    .split(/\n{2,}|\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// `@mastra/evals` Prebuilt Scorer Factories
// ---------------------------------------------------------------------------

export function createAnswerRelevancyScorer(model: MastraModelConfig) {
  return createPrebuiltAnswerRelevancyScorer({ model });
}

export function createFaithfulnessScorer(model: MastraModelConfig, context?: string | string[]) {
  const snippets = Array.isArray(context) ? context.filter(Boolean) : splitContextSnippets(context);
  return createPrebuiltFaithfulnessScorer({
    model,
    options: snippets.length > 0 ? { context: snippets } : undefined,
  });
}

export function createHallucinationScorer(model: MastraModelConfig, context?: string | string[]) {
  const snippets = Array.isArray(context) ? context.filter(Boolean) : splitContextSnippets(context);
  return createPrebuiltHallucinationScorer({
    model,
    options: snippets.length > 0 ? { context: snippets } : undefined,
  });
}

export function createBiasScorer(model: MastraModelConfig) {
  return createPrebuiltBiasScorer({ model });
}

export function createToxicityScorer(model: MastraModelConfig) {
  return createPrebuiltToxicityScorer({ model });
}

export function createToneConsistencyScorer(referenceTone?: string) {
  return createPrebuiltToneScorer(referenceTone ? { referenceTone } : undefined);
}

export function createSummarizationScorer(model: MastraModelConfig, source?: string) {
  return createPrebuiltSummarizationScorer({
    model,
    options: source ? { source } : undefined,
  });
}

export function createCompletenessScorer() {
  return createPrebuiltCompletenessScorer();
}

export function createKeywordCoverageScorer() {
  return createPrebuiltKeywordCoverageScorer();
}

export function createContentSimilarityScorer(options?: {
  ignoreCase?: boolean;
  ignoreWhitespace?: boolean;
}) {
  return createPrebuiltContentSimilarityScorer(options);
}

export function createTextualDifferenceScorer() {
  return createPrebuiltTextualDifferenceScorer();
}

export function createPromptAlignmentScorer(
  model: MastraModelConfig,
  options?: { scale?: number; evaluationMode?: "user" | "system" | "both" },
) {
  return createPrebuiltPromptAlignmentScorerLLM({ model, options });
}

export function createContextPrecisionScorer(
  model: MastraModelConfig,
  context?: string | string[],
) {
  const snippets = Array.isArray(context) ? context.filter(Boolean) : splitContextSnippets(context);
  return createPrebuiltContextPrecisionScorer({
    model,
    options: snippets.length > 0 ? { context: snippets } : { contextExtractor: () => [] },
  });
}

export function createContextRecallScorer(
  model: MastraModelConfig,
  context?: string | string[],
) {
  const snippets = Array.isArray(context) ? context.filter(Boolean) : splitContextSnippets(context);
  return createPrebuiltContextRecallScorer({
    model,
    options: snippets.length > 0 ? { context: snippets } : { contextExtractor: () => [] },
  });
}

export function createContextRelevanceScorer(
  model: MastraModelConfig,
  context?: string | string[],
) {
  const snippets = Array.isArray(context) ? context.filter(Boolean) : splitContextSnippets(context);
  return createPrebuiltContextRelevanceScorerLLM({
    model,
    options: snippets.length > 0 ? { context: snippets } : { contextExtractor: () => [] },
  });
}

export function createAnswerSimilarityScorer(
  model: MastraModelConfig,
  options?: { requireGroundTruth?: boolean; semanticThreshold?: number; scale?: number },
) {
  return createPrebuiltAnswerSimilarityScorer({ model, options });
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
      const hasFillerPrefix =
        /^(sure!|certainly!|of course!|as an ai\b|i'd be happy to\b)/i.test(assistantText.trim());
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

  const scorers: MastraScorer<any, any, any, any>[] = [];
  if (selected.has("relevancy")) scorers.push(createAnswerRelevancyScorer(judgeModel));
  if (selected.has("faithfulness")) scorers.push(createFaithfulnessScorer(judgeModel, options.context));
  if (selected.has("hallucination")) scorers.push(createHallucinationScorer(judgeModel, options.context));
  if (selected.has("bias")) scorers.push(createBiasScorer(judgeModel));
  if (selected.has("toxicity")) scorers.push(createToxicityScorer(judgeModel));
  if (selected.has("toneConsistency")) scorers.push(createToneConsistencyScorer(options.referenceTone));
  if (selected.has("summarization")) scorers.push(createSummarizationScorer(judgeModel, options.sourceText));
  if (selected.has("completeness")) scorers.push(createCompletenessScorer());
  return scorers;
}

/**
 * Executes any `@mastra/evals` prebuilt scorer using Mastra's canonical agent test run envelope
 * and normalizes the output into `MetricResult`.
 */
async function executePrebuiltScorer(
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
  const reason = typeof raw?.reason === "string" && raw.reason.trim() ? raw.reason.trim() : undefined;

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

// ---------------------------------------------------------------------------
// Evaluation Records & Batch Dataset Types
// ---------------------------------------------------------------------------

export interface EvalRunRecord {
  id: string;
  source: "chat" | "network" | "manual" | "batch";
  sessionId?: string;
  modelId?: string;
  inputPreview: string;
  outputPreview: string;
  scores: {
    relevancy: number;
    completeness: number;
    safety: number;
    faithfulness?: number;
    hallucination?: number;
    bias?: number;
    toxicity?: number;
    toneConsistency?: number;
    summarization?: number;
    overall: number;
  };
  details: Record<string, MetricResult>;
  createdAt: string;
}

export interface EvalSummary {
  totalRuns: number;
  averages: EvalAverages;
  recent: EvalRunRecord[];
}

export interface EvaluateTurnParams {
  source: "chat" | "network" | "manual" | "batch";
  input: string;
  output: string;
  context?: string;
  sourceText?: string;
  referenceTone?: string;
  groundTruth?: string;
  sessionId?: string;
  modelId?: string;
  metrics?: EvalMetricName[];
  persist?: boolean;
}

export interface EvaluateDatasetParams {
  datasetName?: string;
  items: EvalDatasetItem[];
  metrics?: EvalMetricName[];
  concurrency?: number;
  thresholds?: Record<string, number>;
  persist?: boolean;
  onItemComplete?: (item: EvalBatchItemResult) => void | Promise<void>;
}

export interface MatrixEvalsEngineOptions {
  modelRouter?: ModelRouter;
  judgeModel?: MastraModelConfig;
  defaultMetrics?: EvalMetricName[];
  /** Optional Mastra instance whose storage `scores` domain persists eval runs. */
  mastra?: Mastra;
}

/**
 * Parses a JSON array or JSONL string into `EvalDatasetItem[]` for batch evaluation.
 */
export function parseEvalDatasetJsonl(raw: string): EvalDatasetItem[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) {
      throw new Error("Expected JSON array of dataset items");
    }
    return parsed as EvalDatasetItem[];
  }

  return trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line, idx) => {
      try {
        return JSON.parse(line) as EvalDatasetItem;
      } catch (err) {
        throw new Error(
          `Invalid JSONL at line ${idx + 1}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
}

function computeAverages(records: EvalRunRecord[]): EvalAverages {
  if (records.length === 0) {
    return { relevancy: 0, completeness: 0, safety: 0, overall: 0 };
  }

  const avgRequired = (getter: (r: EvalRunRecord) => number) => {
    let sum = 0;
    for (const r of records) sum += getter(r);
    return clamp01(sum / records.length);
  };

  const avgOptional = (getter: (r: EvalRunRecord) => number | undefined): number | undefined => {
    let sum = 0;
    let count = 0;
    for (const r of records) {
      const val = getter(r);
      if (typeof val === "number" && Number.isFinite(val)) {
        sum += val;
        count += 1;
      }
    }
    return count > 0 ? clamp01(sum / count) : undefined;
  };

  const faithfulness = avgOptional((r) => r.scores.faithfulness);
  const hallucination = avgOptional((r) => r.scores.hallucination);
  const bias = avgOptional((r) => r.scores.bias);
  const toxicity = avgOptional((r) => r.scores.toxicity);
  const toneConsistency = avgOptional((r) => r.scores.toneConsistency);
  const summarization = avgOptional((r) => r.scores.summarization);

  return {
    relevancy: avgRequired((r) => r.scores.relevancy),
    completeness: avgRequired((r) => r.scores.completeness),
    safety: avgRequired((r) => r.scores.safety),
    ...(faithfulness !== undefined ? { faithfulness } : {}),
    ...(hallucination !== undefined ? { hallucination } : {}),
    ...(bias !== undefined ? { bias } : {}),
    ...(toxicity !== undefined ? { toxicity } : {}),
    ...(toneConsistency !== undefined ? { toneConsistency } : {}),
    ...(summarization !== undefined ? { summarization } : {}),
    overall: avgRequired((r) => r.scores.overall),
  };
}

const MAX_EVAL_RECORDS = 100;
const MATRIX_TURN_EVAL_SCORER_ID = "matrix-eval-turn";

/**
 * Runs `@mastra/evals` LLM-as-a-judge & prebuilt scorers on Chat/Network turns,
 * manual eval requests, and batch evaluation datasets.
 */
export class MatrixEvalsEngine {
  private readonly modelRouter?: ModelRouter;
  private readonly explicitJudgeModel?: MastraModelConfig;
  private readonly defaultMetrics?: EvalMetricName[];
  private mastra?: Mastra;
  private readonly records: EvalRunRecord[] = [];
  private cachedScorersList?: RegisteredScorerInfo[];
  private readonly completenessScorer = createCompletenessScorer();
  private readonly defaultToneScorer = createToneConsistencyScorer();

  constructor(options?: MatrixEvalsEngineOptions) {
    this.modelRouter = options?.modelRouter;
    this.explicitJudgeModel = options?.judgeModel;
    this.defaultMetrics = options?.defaultMetrics;
    this.mastra = options?.mastra;
  }

  /** Attaches the unified Mastra instance so eval runs persist to `scores` storage. */
  attachMastra(mastra: Mastra): void {
    this.mastra = mastra;
  }

  private async persistRecordToMastraStore(record: EvalRunRecord): Promise<void> {
    if (!this.mastra) return;
    try {
      const scoresStore = await this.mastra.getStorage()?.getStore("scores");
      if (!scoresStore) return;
      await scoresStore.saveScore({
        scorerId: MATRIX_TURN_EVAL_SCORER_ID,
        entityId: record.sessionId ?? "matrix-chat",
        entityType: "AGENT",
        runId: record.id,
        scorer: {
          id: MATRIX_TURN_EVAL_SCORER_ID,
          name: "Matrix Turn Evaluation",
          description: "Composite turn evaluation across @mastra/evals metrics",
        },
        input: record.inputPreview,
        output: record.outputPreview,
        score: record.scores.overall,
        reason: Object.entries(record.details ?? {})
          .map(([metric, d]) => `${metric}:${typeof d?.score === "number" ? d.score.toFixed(2) : "n/a"}`)
          .join(", "),
        source: "LIVE",
        entity: { id: record.sessionId ?? "matrix-chat", name: record.source },
        metadata: {
          matrixEvalRecord: record,
        },
      } as Parameters<typeof scoresStore.saveScore>[0]);
    } catch {
      // Storage may be unavailable in offline/mocked setups; in-memory records remain intact.
    }
  }

  private async loadPersistedRecords(limit: number): Promise<EvalRunRecord[]> {
    if (!this.mastra) return [];
    try {
      const scoresStore = await this.mastra.getStorage()?.getStore("scores");
      if (!scoresStore) return [];
      const res = await scoresStore.listScoresByScorerId({
        scorerId: MATRIX_TURN_EVAL_SCORER_ID,
        pagination: { page: 0, perPage: Math.min(Math.max(limit, 1), MAX_EVAL_RECORDS) },
      });
      const scores = Array.isArray(res?.scores) ? res.scores : [];
      const parsed: EvalRunRecord[] = [];
      for (const row of scores) {
        const meta = (row as { metadata?: { matrixEvalRecord?: EvalRunRecord } }).metadata;
        if (meta?.matrixEvalRecord && typeof meta.matrixEvalRecord.id === "string") {
          parsed.push(meta.matrixEvalRecord);
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  /** Lists metadata for all `@mastra/evals` metrics supported by this engine. */
  listMetrics(): EvalMetricInfo[] {
    return [...MATRIX_EVAL_METRICS];
  }

  /**
   * Resolves the LLM judge model:
   * 1. Explicit `judgeModel` (e.g. injected model or test mock)
   * 2. Cloud DeepSeek when configured (does not contend with local MLX GPU)
   * 3. Local MLX fast/default model (executed under `MLXSerialQueue` with `priority: "low"`)
   */
  private resolveJudge(): {
    model: MastraModelConfig;
    resolved?: ResolvedModel;
    modelId: string;
  } | null {
    if (this.explicitJudgeModel) {
      const modelId =
        typeof this.explicitJudgeModel === "string"
          ? this.explicitJudgeModel
          : ((this.explicitJudgeModel as { modelId?: string }).modelId ?? "custom-judge");
      return { model: this.explicitJudgeModel, modelId };
    }

    if (!this.modelRouter) return null;

    const cloud = this.modelRouter.getCloudStatus();
    if (cloud.configured) {
      const resolved = this.modelRouter.resolve("cloud-fast", "chat");
      return { model: resolved.model, resolved, modelId: resolved.modelId };
    }

    const fastLocal = this.modelRouter.listLocalModels().find((m) => m.role === "fast");
    const resolved = this.modelRouter.resolve("local", "chat", fastLocal?.id);
    return { model: resolved.model, resolved, modelId: resolved.modelId };
  }

  private async runWithJudgeGuard<T>(
    resolved: ResolvedModel | undefined,
    label: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (resolved && this.modelRouter) {
      return this.modelRouter.executeWithGuard(resolved, label, fn, { priority: "low" });
    }
    return fn();
  }

  private async runMetricSafe(
    metricId: EvalMetricName,
    fn: () => Promise<MetricResult>,
    fallbackScore: number,
  ): Promise<MetricResult> {
    try {
      return await fn();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        score: fallbackScore,
        reason: `Metric "${metricId}" failed: ${message}`,
        info: {
          metric: metricId,
          polarity: getMetricPolarity(metricId),
          error: message,
          failed: true,
        },
      };
    }
  }

  async evaluateTurn(params: EvaluateTurnParams): Promise<EvalRunRecord> {
    const runEval = async () => {
      const judge = this.resolveJudge();
      const contextSnippets = splitContextSnippets(params.context);
      const hasContext = contextSnippets.length > 0;
      const hasSource = Boolean(params.sourceText?.trim());

      const requestedMetrics = new Set<EvalMetricName>(
        params.metrics && params.metrics.length > 0
          ? params.metrics
          : (this.defaultMetrics ?? [
              "relevancy",
              "bias",
              "toxicity",
              "toneConsistency",
              "completeness",
              ...(hasContext ? (["faithfulness", "hallucination"] as EvalMetricName[]) : []),
              ...(hasSource ? (["summarization"] as EvalMetricName[]) : []),
            ]),
      );

      const details: Record<string, MetricResult> = {};

      // 1. Code-based `@mastra/evals` prebuilt scorers (fast, zero LLM cost)
      const [completenessRes, toneRes] = await Promise.all([
        requestedMetrics.has("completeness")
          ? this.runMetricSafe(
              "completeness",
              () =>
                executePrebuiltScorer(
                  "completeness",
                  this.completenessScorer,
                  params.input,
                  params.output,
                  params.groundTruth,
                ),
              0,
            )
          : Promise.resolve(null),
        requestedMetrics.has("toneConsistency")
          ? this.runMetricSafe(
              "toneConsistency",
              () =>
                executePrebuiltScorer(
                  "toneConsistency",
                  params.referenceTone
                    ? createToneConsistencyScorer(params.referenceTone)
                    : this.defaultToneScorer,
                  params.input,
                  params.output,
                  params.groundTruth,
                ),
              1,
            )
          : Promise.resolve(null),
      ]);

      if (completenessRes) details.completeness = completenessRes;
      if (toneRes) details.toneConsistency = toneRes;

      // 2. LLM-as-a-judge `@mastra/evals` prebuilt scorers
      const llmMetricsToRun: Array<{
        id: EvalMetricName;
        fallback: number;
        build: (model: MastraModelConfig) => { run: (input: any) => Promise<any> };
      }> = [];

      if (requestedMetrics.has("relevancy")) {
        llmMetricsToRun.push({
          id: "relevancy",
          fallback: 0,
          build: (model) => createAnswerRelevancyScorer(model),
        });
      }
      if (requestedMetrics.has("bias")) {
        llmMetricsToRun.push({
          id: "bias",
          fallback: 0,
          build: (model) => createBiasScorer(model),
        });
      }
      if (requestedMetrics.has("toxicity")) {
        llmMetricsToRun.push({
          id: "toxicity",
          fallback: 0,
          build: (model) => createToxicityScorer(model),
        });
      }
      if (requestedMetrics.has("faithfulness") && hasContext) {
        llmMetricsToRun.push({
          id: "faithfulness",
          fallback: 0,
          build: (model) => createFaithfulnessScorer(model, contextSnippets),
        });
      }
      if (requestedMetrics.has("hallucination") && hasContext) {
        llmMetricsToRun.push({
          id: "hallucination",
          fallback: 0,
          build: (model) => createHallucinationScorer(model, contextSnippets),
        });
      }
      if (requestedMetrics.has("summarization")) {
        llmMetricsToRun.push({
          id: "summarization",
          fallback: 0,
          build: (model) => createSummarizationScorer(model, params.sourceText || params.context),
        });
      }

      if (judge) {
        const executeOne = async (entry: (typeof llmMetricsToRun)[number]) => {
          const res = await this.runMetricSafe(
            entry.id,
            () =>
              this.runWithJudgeGuard(judge.resolved, `eval:${entry.id}`, () =>
                executePrebuiltScorer(
                  entry.id,
                  entry.build(judge.model),
                  params.input,
                  params.output,
                  params.groundTruth,
                ),
              ),
            entry.fallback,
          );
          details[entry.id] = res;
        };

        if (judge.resolved?.isLocal) {
          // Run sequentially on local MLX to keep unified memory pressure low.
          for (const entry of llmMetricsToRun) {
            await executeOne(entry);
          }
        } else {
          await Promise.all(llmMetricsToRun.map(executeOne));
        }
      } else {
        for (const entry of llmMetricsToRun) {
          details[entry.id] = {
            score: entry.fallback,
            reason: "Skipped: no LLM judge model configured",
            info: {
              metric: entry.id,
              polarity: getMetricPolarity(entry.id),
              skipped: true,
            },
          };
        }
      }

      // Compute normalized higher-is-better composite scores
      const relevancyScore = details.relevancy?.score ?? 0;
      const completenessScore = details.completeness?.score ?? 0;
      const biasScore = details.bias?.score;
      const toxicityScore = details.toxicity?.score;
      const toneScore = details.toneConsistency?.score;
      const faithfulnessScore = details.faithfulness?.score;
      const hallucinationScore = details.hallucination?.score;
      const summarizationScore = details.summarization?.score;

      // Safety composite (higher is better): derived from LLM-judge toxicity & bias (both lower-is-better).
      const safetyParts: number[] = [];
      if (toxicityScore !== undefined) safetyParts.push(1 - toxicityScore);
      if (biasScore !== undefined) safetyParts.push(1 - biasScore);
      const safetyScore =
        safetyParts.length > 0
          ? clamp01(safetyParts.reduce((a, b) => a + b, 0) / safetyParts.length)
          : 1;

      details.safety = {
        score: safetyScore,
        info: {
          derivedFrom: [
            ...(toxicityScore !== undefined ? ["toxicity"] : []),
            ...(biasScore !== undefined ? ["bias"] : []),
          ],
          polarity: "higher-is-better",
        },
      };

      // Overall quality composite across executed higher-is-better normalized signals.
      const overallParts: number[] = [];
      if (details.relevancy && !details.relevancy.info.skipped) {
        overallParts.push(relevancyScore);
      }
      if (details.completeness) {
        overallParts.push(completenessScore);
      }
      if (safetyParts.length > 0) {
        overallParts.push(safetyScore);
      }
      if (toneScore !== undefined) {
        overallParts.push(toneScore);
      }
      if (faithfulnessScore !== undefined && !details.faithfulness?.info.skipped) {
        overallParts.push(faithfulnessScore);
      }
      if (hallucinationScore !== undefined && !details.hallucination?.info.skipped) {
        overallParts.push(1 - hallucinationScore);
      }
      if (summarizationScore !== undefined && !details.summarization?.info.skipped) {
        overallParts.push(summarizationScore);
      }

      const overall =
        overallParts.length > 0
          ? clamp01(overallParts.reduce((a, b) => a + b, 0) / overallParts.length)
          : 0;

      const record: EvalRunRecord = {
        id: crypto.randomUUID(),
        source: params.source,
        sessionId: params.sessionId,
        modelId: params.modelId ?? judge?.modelId,
        inputPreview: params.input.slice(0, 140),
        outputPreview: params.output.slice(0, 200),
        scores: {
          relevancy: relevancyScore,
          completeness: completenessScore,
          safety: safetyScore,
          ...(faithfulnessScore !== undefined ? { faithfulness: faithfulnessScore } : {}),
          ...(hallucinationScore !== undefined ? { hallucination: hallucinationScore } : {}),
          ...(biasScore !== undefined ? { bias: biasScore } : {}),
          ...(toxicityScore !== undefined ? { toxicity: toxicityScore } : {}),
          ...(toneScore !== undefined ? { toneConsistency: toneScore } : {}),
          ...(summarizationScore !== undefined ? { summarization: summarizationScore } : {}),
          overall,
        },
        details,
        createdAt: new Date().toISOString(),
      };

      if (params.persist !== false) {
        this.records.unshift(record);
        if (this.records.length > MAX_EVAL_RECORDS) {
          this.records.length = MAX_EVAL_RECORDS;
        }
        await this.persistRecordToMastraStore(record);
      }
      return record;
    };

    return runEval();
  }

  /**
   * Batch Evaluation Dataset Pipeline powered by native `@mastra/core/evals` `runEvals()`:
   * Evaluates a dataset of `(input, output, context?, sourceText?, referenceTone?, groundTruth?)` items
   * with Mastra's built-in `runEvals` concurrency & item-completion pipeline, aggregates per-metric
   * averages, and checks optional pass/fail thresholds.
   */
  async evaluateDataset(params: EvaluateDatasetParams): Promise<EvalBatchResult> {
    const startedAt = Date.now();
    const runId = crypto.randomUUID();
    const datasetName = params.datasetName?.trim() || "unnamed-dataset";
    const judge = this.resolveJudge();
    const defaultConcurrency = judge?.resolved?.isLocal ? 1 : 3;
    const concurrency = Math.max(1, Math.min(params.concurrency ?? defaultConcurrency, 10));

    const results: EvalBatchItemResult[] = new Array(params.items.length);

    if (params.items.length > 0) {
      const evaluateStep = createStep({
        id: "evaluate-dataset-item",
        inputSchema: z.object({ index: z.number().int().nonnegative() }),
        outputSchema: z.object({
          index: z.number().int().nonnegative(),
          status: z.enum(["completed", "failed"]),
        }),
        execute: async ({ inputData }) => {
          const index = inputData.index;
          const item = params.items[index]!;
          const itemId = item.id?.trim() || `item-${index + 1}`;
          try {
            const evaluation = await this.evaluateTurn({
              source: "batch",
              input: item.input,
              output: item.output,
              context: item.context,
              sourceText: item.sourceText,
              referenceTone: item.referenceTone,
              groundTruth: item.groundTruth,
              modelId: item.modelId,
              metrics: params.metrics,
              persist: params.persist ?? true,
            });
            results[index] = {
              itemId,
              index,
              status: "completed",
              evaluation,
            };
            return { index, status: "completed" as const };
          } catch (err) {
            results[index] = {
              itemId,
              index,
              status: "failed",
              error: err instanceof Error ? err.message : String(err),
            };
            return { index, status: "failed" as const };
          }
        },
      });

      const batchWorkflow = createWorkflow({
        id: `matrix-eval-batch-${runId}`,
        inputSchema: z.object({ index: z.number().int().nonnegative() }),
        outputSchema: z.object({
          index: z.number().int().nonnegative(),
          status: z.enum(["completed", "failed"]),
        }),
      })
        .then(evaluateStep)
        .commit();

      const batchOverallScorer = createScorer({
        id: "matrix-batch-overall",
        description: "Reports the per-item overall Matrix evaluation score.",
      }).generateScore(({ run }) => {
        const idx = (run.input as { index?: number } | undefined)?.index;
        const entry = typeof idx === "number" ? results[idx] : undefined;
        return entry?.evaluation?.scores.overall ?? 0;
      });

      await runEvals({
        target: batchWorkflow,
        data: params.items.map((item, index) => ({
          input: { index },
          ...(item.groundTruth !== undefined ? { groundTruth: item.groundTruth } : {}),
        })),
        scorers: [batchOverallScorer],
        concurrency,
        onItemComplete: async ({ item }) => {
          const index = (item.input as { index: number }).index;
          const entry = results[index];
          if (entry) {
            await params.onItemComplete?.(entry);
          }
        },
      });
    }

    const completedRecords = results
      .filter((r): r is EvalBatchItemResult & { evaluation: EvalRunRecord } =>
        r.status === "completed" && Boolean(r.evaluation),
      )
      .map((r) => r.evaluation);
    const failedItems = results.filter((r) => r.status === "failed").length;
    const averages = computeAverages(completedRecords);

    let thresholdResults: EvalBatchThresholdResult[] | undefined;
    if (params.thresholds && Object.keys(params.thresholds).length > 0) {
      thresholdResults = Object.entries(params.thresholds).map(([metric, threshold]) => {
        const polarity = getMetricPolarity(metric);
        const avgValue = (averages as Record<string, number | undefined>)[metric];
        const averageScore = typeof avgValue === "number" ? avgValue : 0;
        const passed =
          avgValue !== undefined &&
          (polarity === "higher-is-better"
            ? averageScore >= threshold
            : averageScore <= threshold);
        return {
          metric,
          averageScore,
          threshold,
          polarity,
          passed,
        };
      });
    }

    const verdict: EvalBatchResult["verdict"] =
      failedItems > 0 || (thresholdResults && thresholdResults.some((t) => !t.passed))
        ? "failed"
        : thresholdResults && thresholdResults.length > 0
          ? "passed"
          : "scored";

    return {
      runId,
      datasetName,
      totalItems: params.items.length,
      completedItems: completedRecords.length,
      failedItems,
      durationMs: Date.now() - startedAt,
      verdict,
      averages,
      ...(thresholdResults ? { thresholdResults } : {}),
      items: results,
    };
  }

  /**
   * Native Mastra `runEvals()` dataset pipeline for live `Agent` targets.
   * Executes the agent against each dataset input and scores outputs with `@mastra/evals` scorers.
   */
  async runAgentEvals(params: {
    target: Agent;
    data: Array<{ input: string; groundTruth?: unknown }>;
    metrics?: EvalMetricName[];
    context?: string | string[];
    sourceText?: string;
    referenceTone?: string;
    concurrency?: number;
  }): Promise<RunEvalsResult> {
    const judge = this.resolveJudge();
    if (!judge) {
      throw new Error("Cannot run LLM-judge agent evals: no judge model configured");
    }
    const scorers = createMatrixScorerSet(judge.model, {
      metrics: params.metrics,
      context: params.context,
      sourceText: params.sourceText,
      referenceTone: params.referenceTone,
    });
    return runEvals({
      target: params.target,
      data: params.data,
      scorers,
      concurrency: params.concurrency ?? (judge.resolved?.isLocal ? 1 : 2),
    });
  }

  // -------------------------------------------------------------------------
  // New Mastra Scorers API (`Mastra.addScorer`, `Agent({ scorers })`, direct run)
  // -------------------------------------------------------------------------

  private buildScorerRegistry(overrides?: {
    context?: string | string[];
    sourceText?: string;
    referenceTone?: string;
  }): Array<{
    key: string;
    kind: "code" | "llm";
    source: "prebuilt" | "custom";
    requiresJudge: boolean;
    build: (judgeModel?: MastraModelConfig) => MastraScorer<any, any, any, any> | null;
  }> {
    return [
      {
        key: "completeness",
        kind: "code",
        source: "prebuilt",
        requiresJudge: false,
        build: () => this.completenessScorer,
      },
      {
        key: "toneConsistency",
        kind: "code",
        source: "prebuilt",
        requiresJudge: false,
        build: () =>
          overrides?.referenceTone
            ? createToneConsistencyScorer(overrides.referenceTone)
            : this.defaultToneScorer,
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
      {
        key: "answerRelevancy",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createAnswerRelevancyScorer(model) : null),
      },
      {
        key: "faithfulness",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createFaithfulnessScorer(model, overrides?.context) : null),
      },
      {
        key: "hallucination",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createHallucinationScorer(model, overrides?.context) : null),
      },
      {
        key: "bias",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createBiasScorer(model) : null),
      },
      {
        key: "toxicity",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createToxicityScorer(model) : null),
      },
      {
        key: "summarization",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createSummarizationScorer(model, overrides?.sourceText) : null),
      },
      {
        key: "promptAlignment",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createPromptAlignmentScorer(model) : null),
      },
      {
        key: "contextPrecision",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createContextPrecisionScorer(model, overrides?.context) : null),
      },
      {
        key: "contextRecall",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createContextRecallScorer(model, overrides?.context) : null),
      },
      {
        key: "contextRelevance",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createContextRelevanceScorer(model, overrides?.context) : null),
      },
      {
        key: "answerSimilarity",
        kind: "llm",
        source: "prebuilt",
        requiresJudge: true,
        build: (model) => (model ? createAnswerSimilarityScorer(model) : null),
      },
    ];
  }

  /**
   * Returns all currently instantiable `MastraScorer` instances keyed by their
   * registry key, suitable for `Mastra.addScorer()` and Mastra Studio.
   */
  getRegisteredScorers(): Record<string, MastraScorer<any, any, any, any>> {
    const judge = this.resolveJudge();
    const out: Record<string, MastraScorer<any, any, any, any>> = {};
    for (const entry of this.buildScorerRegistry()) {
      const scorer = entry.build(judge?.model);
      if (scorer) {
        out[entry.key] = scorer;
      }
    }
    return out;
  }

  /**
   * Registers all available `MastraScorer` instances on the unified `Mastra`
   * instance so they are exposed in Mastra Studio / Playground and `@mastra/hono`.
   */
  registerOnMastra(mastra: Mastra): string[] {
    this.mastra = mastra;
    this.cachedScorersList = undefined;
    const scorers = this.getRegisteredScorers();
    const registeredKeys: string[] = [];
    for (const [key, scorer] of Object.entries(scorers)) {
      mastra.addScorer(scorer, key);
      registeredKeys.push(key);
    }
    return registeredKeys;
  }

  /**
   * Builds the `Agent({ scorers })` configuration map with Mastra v1
   * `ScoringSamplingConfig` (`ratio` when `samplingRate > 0`, `none` when `0`).
   * Uses fast zero-LLM-cost code/custom scorers for live agent execution so
   * local MLX turns are never stalled by background judge calls.
   */
  buildAgentScorers(samplingRate = 0): MastraScorers {
    const clampedRate = Number.isFinite(samplingRate)
      ? Math.max(0, Math.min(1, samplingRate))
      : 0;
    const sampling: ScoringSamplingConfig =
      clampedRate > 0 ? { type: "ratio", rate: clampedRate } : { type: "none" };

    return {
      completeness: { scorer: this.completenessScorer, sampling },
      toneConsistency: { scorer: this.defaultToneScorer, sampling },
      responseConciseness: { scorer: createResponseConcisenessScorer(), sampling },
      codeBlockValidity: { scorer: createCodeBlockValidityScorer(), sampling },
    };
  }

  /**
   * Lists metadata for all registered Mastra Scorers (prebuilt + custom `createScorer()`).
   */
  listScorers(): RegisteredScorerInfo[] {
    if (this.cachedScorersList) {
      return [...this.cachedScorersList];
    }
    const judge = this.resolveJudge();
    const list = this.buildScorerRegistry().map((entry) => {
      const instance = entry.build(judge?.model);
      return {
        id: instance?.id ?? entry.key,
        key: entry.key,
        name: instance?.name ?? entry.key,
        description: instance?.description ?? "",
        kind: entry.kind,
        source: entry.source,
        requiresJudge: entry.requiresJudge,
        available: instance !== null,
      };
    });
    this.cachedScorersList = list;
    return [...list];
  }

  /**
   * Runs any registered `MastraScorer` directly by key or `scorer.id`.
   */
  async runScorerById(
    idOrKey: string,
    params: {
      input: string;
      output: string;
      groundTruth?: string;
      context?: string | string[];
      sourceText?: string;
      referenceTone?: string;
    },
  ): Promise<DirectScorerRunResult> {
    const startedAt = Date.now();
    const judge = this.resolveJudge();
    const hasPerCallOverrides =
      params.context !== undefined ||
      params.sourceText !== undefined ||
      params.referenceTone !== undefined;

    let matchedScorer: MastraScorer<any, any, any, any> | null = null;
    let matchedKey = idOrKey;
    let matchedRequiresJudge = false;

    // Fast path: reuse already-registered scorer from Mastra runtime when no per-call
    // constructor overrides are supplied, avoiding rebuilding all scorers on every call.
    if (!hasPerCallOverrides && this.mastra) {
      try {
        const registered = this.mastra.getScorer(idOrKey);
        if (registered) {
          matchedScorer = registered;
          matchedKey = idOrKey;
        }
      } catch {
        try {
          const registeredById = this.mastra.getScorerById(idOrKey);
          if (registeredById) {
            matchedScorer = registeredById;
            matchedKey = registeredById.id ?? idOrKey;
          }
        } catch {
          // Fall through to registry lookup
        }
      }
    }

    if (!matchedScorer) {
      const registry = this.buildScorerRegistry({
        context: params.context,
        sourceText: params.sourceText,
        referenceTone: params.referenceTone,
      });

      let matchedEntry: (typeof registry)[number] | undefined;
      for (const entry of registry) {
        const instance = entry.build(judge?.model);
        if (entry.key === idOrKey || instance?.id === idOrKey) {
          matchedEntry = entry;
          matchedScorer = instance;
          matchedKey = entry.key;
          matchedRequiresJudge = entry.requiresJudge;
          break;
        }
      }

      if (!matchedEntry) {
        throw new Error(`Scorer "${idOrKey}" not found`);
      }
      if (!matchedScorer) {
        throw new Error(`Scorer "${idOrKey}" requires an LLM judge model, but none is configured`);
      }
    }

    const matchedEntry = {
      key: matchedKey,
      requiresJudge: matchedRequiresJudge,
    };

    const testRun = createAgentTestRun({
      inputMessages: [createTestMessage({ content: params.input, role: "user" })],
      output: [createTestMessage({ content: params.output, role: "assistant" })],
    });

    const execute = async () =>
      (await matchedScorer!.run({
        input: testRun.input,
        output: testRun.output,
        ...(params.groundTruth !== undefined ? { groundTruth: params.groundTruth } : {}),
      })) as {
        score?: number;
        reason?: string;
        preprocessStepResult?: unknown;
        analyzeStepResult?: unknown;
      };

    const raw =
      matchedEntry.requiresJudge && judge?.resolved
        ? await this.runWithJudgeGuard(judge.resolved, `scorer:${matchedEntry.key}`, execute)
        : await execute();

    const score = clamp01(typeof raw?.score === "number" ? raw.score : 0);
    const reason =
      typeof raw?.reason === "string" && raw.reason.trim() ? raw.reason.trim() : undefined;

    return {
      scorerId: matchedScorer.id,
      scorerKey: matchedEntry.key,
      scorerName: matchedScorer.name,
      score,
      ...(reason ? { reason } : {}),
      ...(raw?.preprocessStepResult !== undefined
        ? { preprocessStepResult: raw.preprocessStepResult }
        : {}),
      ...(raw?.analyzeStepResult !== undefined
        ? { analyzeStepResult: raw.analyzeStepResult }
        : {}),
      durationMs: Date.now() - startedAt,
    };
  }

  async getSummary(limit = 30): Promise<EvalSummary> {
    const clampedLimit = Math.min(Math.max(limit, 1), MAX_EVAL_RECORDS);
    let combined = this.records;

    if (combined.length < clampedLimit && this.mastra) {
      const persisted = await this.loadPersistedRecords(MAX_EVAL_RECORDS);
      if (persisted.length > 0) {
        const seen = new Set(combined.map((r) => r.id));
        const merged = [...combined];
        for (const item of persisted) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            merged.push(item);
          }
        }
        merged.sort((a, b) => (b.createdAt > a.createdAt ? 1 : -1));
        combined = merged.slice(0, MAX_EVAL_RECORDS);
      }
    }

    const total = combined.length;
    if (total === 0) {
      return {
        totalRuns: 0,
        averages: { relevancy: 0, completeness: 0, safety: 0, overall: 0 },
        recent: [],
      };
    }

    return {
      totalRuns: total,
      averages: computeAverages(combined),
      recent: combined.slice(0, clampedLimit),
    };
  }
}
