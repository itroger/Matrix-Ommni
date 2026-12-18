import type { Mastra } from "@mastra/core";
import type { Agent } from "@mastra/core/agent";
import {
  createScorer,
  type MastraScorer,
  type MastraScorers,
  type RunEvalsResult,
  runEvals,
  type ScoringSamplingConfig,
} from "@mastra/core/evals";
import type { MastraModelConfig } from "@mastra/core/llm";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import {
  createAnswerRelevancyScorer,
  createBiasScorer,
  createCompletenessScorer,
  createFaithfulnessScorer,
  createHallucinationScorer,
  createSummarizationScorer,
  createToneScorer,
  createToxicityScorer,
} from "@mastra/evals/scorers/prebuilt";
import { createAgentTestRun, createTestMessage } from "@mastra/evals/scorers/utils";
import { type ModelRouter, type ResolvedModel, unshiftBounded } from "@matrix-agent/core-infra";
import type {
  EvalBatchItemResult,
  EvalBatchResult,
  EvalBatchThresholdResult,
  EvalMetricInfo,
  EvalMetricName,
} from "@matrix-agent/shared-types";
import { z } from "zod";
import {
  buildMatrixScorerRegistry,
  clamp01,
  createCodeBlockValidityScorer,
  createMatrixScorerSet,
  createResponseConcisenessScorer,
  type DirectScorerRunResult,
  executePrebuiltScorer,
  getMetricPolarity,
  MATRIX_EVAL_METRICS,
  type MatrixScorerSetOptions,
  type MetricPolarity,
  type MetricResult,
  parseEvalDatasetJsonl,
  type RegisteredScorerInfo,
  splitContextSnippets,
} from "../scorers/scorers.ts";
import {
  computeEvalAverages,
  loadPersistedEvalRecords,
  MAX_EVAL_RECORDS,
  persistEvalRecordToMastraStore,
} from "./eval-records.ts";
import type {
  EvaluateDatasetParams,
  EvaluateTurnParams,
  MatrixEvalRunRecord,
  MatrixEvalSummary,
  MatrixEvalsEngineOptions,
} from "./eval-types.ts";

export type {
  EvaluateDatasetParams,
  EvaluateTurnParams,
  MatrixEvalRunRecord,
  MatrixEvalSummary,
  MatrixEvalsEngineOptions,
} from "./eval-types.ts";
export {
  createCodeBlockValidityScorer,
  createMatrixScorerSet,
  createResponseConcisenessScorer,
  type DirectScorerRunResult,
  getMetricPolarity,
  MATRIX_EVAL_METRICS,
  type MatrixScorerSetOptions,
  type MetricPolarity,
  type MetricResult,
  parseEvalDatasetJsonl,
  type RegisteredScorerInfo,
};

/**
 * Runs `@mastra/evals` LLM-as-a-judge & prebuilt scorers on Chat/Network turns,
 * manual eval requests, and batch evaluation datasets.
 *
 * Retained over direct `@mastra/evals` calls for Matrix-specific judge routing
 * (local-only by default, queued with `priority: "background-evals"` so
 * background evals never stall interactive chat), composite safety/overall
 * aggregation, and
 * Mastra `scores` storage persistence.
 */
export class MatrixEvalsEngine {
  private readonly modelRouter?: ModelRouter;
  private readonly explicitJudgeModel?: MastraModelConfig;
  private readonly defaultMetrics?: EvalMetricName[];
  private mastra?: Mastra;
  private readonly records: MatrixEvalRunRecord[] = [];
  private cachedScorersList?: RegisteredScorerInfo[];
  private readonly completenessScorer = createCompletenessScorer();
  private readonly defaultToneScorer = createToneScorer();

  private readonly backgroundEnabled: boolean;
  private readonly localJudgeMaxConcurrency: number;
  private readonly localJudgeMinIntervalMs: number;
  private readonly judgeMaxInputChars: number;
  private readonly backgroundMaxLlmMetrics: number;
  private localJudgeActive = 0;
  private localJudgeWaiters: Array<() => void> = [];
  private lastLocalJudgeStartedAt = 0;
  private readonly resourceStats = {
    localJudgeCalls: 0,
    localJudgeQueued: 0,
    skippedBackgroundMetrics: 0,
    truncatedJudgeInputs: 0,
  };

  constructor(options?: MatrixEvalsEngineOptions) {
    this.modelRouter = options?.modelRouter;
    this.explicitJudgeModel = options?.judgeModel;
    this.defaultMetrics = options?.defaultMetrics;
    this.mastra = options?.mastra;
    this.backgroundEnabled = options?.backgroundEnabled ?? true;
    this.localJudgeMaxConcurrency = Math.max(1, Math.trunc(options?.localJudgeMaxConcurrency ?? 1));
    this.localJudgeMinIntervalMs = Math.max(0, Math.trunc(options?.localJudgeMinIntervalMs ?? 0));
    this.judgeMaxInputChars = Math.max(500, Math.trunc(options?.judgeMaxInputChars ?? 6000));
    this.backgroundMaxLlmMetrics = Math.max(0, Math.trunc(options?.backgroundMaxLlmMetrics ?? 4));
  }

  /** Resource-budget observability for background eval throttling. */
  getResourceStats(): {
    localJudgeCalls: number;
    localJudgeQueued: number;
    skippedBackgroundMetrics: number;
    truncatedJudgeInputs: number;
  } {
    return { ...this.resourceStats };
  }

  private truncateJudgeText(text: string): string {
    if (text.length <= this.judgeMaxInputChars) return text;
    this.resourceStats.truncatedJudgeInputs += 1;
    return `${text.slice(0, this.judgeMaxInputChars)}\n…[truncated for local judge budget]`;
  }

  /**
   * Native gap: `@mastra/evals` prebuilt scorers have no local-MLX-aware
   * concurrency/spacing budget. Matrix serializes local judge calls here so
   * automatic background evaluations cannot pile onto the shared GPU queue.
   */
  private async runLocalJudgeGate<T>(fn: () => Promise<T>): Promise<T> {
    if (this.localJudgeActive >= this.localJudgeMaxConcurrency) {
      this.resourceStats.localJudgeQueued += 1;
      await new Promise<void>((resolve) => this.localJudgeWaiters.push(resolve));
    }
    this.localJudgeActive += 1;
    try {
      const waitMs = this.lastLocalJudgeStartedAt + this.localJudgeMinIntervalMs - Date.now();
      if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
      this.lastLocalJudgeStartedAt = Date.now();
      this.resourceStats.localJudgeCalls += 1;
      return await fn();
    } finally {
      this.localJudgeActive -= 1;
      const next = this.localJudgeWaiters.shift();
      next?.();
    }
  }

  /** Lists metadata for all `@mastra/evals` metrics supported by this engine. */
  listMetrics(): EvalMetricInfo[] {
    return [...MATRIX_EVAL_METRICS];
  }

  /**
   * Resolves the LLM judge model:
   * 1. Explicit `judgeModel` (e.g. injected model or test mock)
   * 2. Local MLX fast/default model (guarded per inference call with `priority: "background-evals"`)
   *
   * Evaluation is implicit background work, so it never auto-selects cloud
   * inference just because DEEPSEEK_API_KEY is configured.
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

    const fastLocal = this.modelRouter.listLocalModels().find((m) => m.role === "fast");
    const resolved = this.modelRouter.resolve("local", "chat", fastLocal?.id, {
      priority: "background-evals",
    });
    return { model: resolved.model, resolved, modelId: resolved.modelId };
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

  async evaluateTurn(params: EvaluateTurnParams): Promise<MatrixEvalRunRecord> {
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
    const automaticBackground = params.source === "network" || params.source === "chat";
    const judgeInput = this.truncateJudgeText(params.input);
    const judgeOutput = this.truncateJudgeText(params.output);
    const judgeContextSnippets = contextSnippets
      .slice(0, 8)
      .map((snippet) => this.truncateJudgeText(snippet));
    const judgeContext = judgeContextSnippets.join("\n\n");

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
                  ? createToneScorer({ referenceTone: params.referenceTone })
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
        build: (model) => createAnswerRelevancyScorer({ model }),
      });
    }
    if (requestedMetrics.has("bias")) {
      llmMetricsToRun.push({
        id: "bias",
        fallback: 0,
        build: (model) => createBiasScorer({ model }),
      });
    }
    if (requestedMetrics.has("toxicity")) {
      llmMetricsToRun.push({
        id: "toxicity",
        fallback: 0,
        build: (model) => createToxicityScorer({ model }),
      });
    }
    if (requestedMetrics.has("faithfulness") && hasContext) {
      llmMetricsToRun.push({
        id: "faithfulness",
        fallback: 0,
        build: (model) =>
          createFaithfulnessScorer({ model, options: { context: judgeContextSnippets } }),
      });
    }
    if (requestedMetrics.has("hallucination") && hasContext) {
      llmMetricsToRun.push({
        id: "hallucination",
        fallback: 0,
        build: (model) =>
          createHallucinationScorer({ model, options: { context: judgeContextSnippets } }),
      });
    }
    if (requestedMetrics.has("summarization")) {
      const source = this.truncateJudgeText(params.sourceText || judgeContext);
      llmMetricsToRun.push({
        id: "summarization",
        fallback: 0,
        build: (model) =>
          createSummarizationScorer({ model, options: source ? { source } : undefined }),
      });
    }

    const automaticDisabled = automaticBackground && !this.backgroundEnabled;
    let judgeMetricsToRun = llmMetricsToRun;
    if (automaticBackground && params.metrics === undefined && !automaticDisabled) {
      judgeMetricsToRun = llmMetricsToRun.slice(0, this.backgroundMaxLlmMetrics);
      const kept = new Set(judgeMetricsToRun.map((entry) => entry.id));
      for (const entry of llmMetricsToRun) {
        if (!kept.has(entry.id)) {
          this.resourceStats.skippedBackgroundMetrics += 1;
          details[entry.id] = {
            score: entry.fallback,
            reason: "Skipped: background LLM-judge metric budget reached",
            info: {
              metric: entry.id,
              polarity: getMetricPolarity(entry.id),
              skipped: true,
              reason: "background-metric-budget",
            },
          };
        }
      }
    }

    if (judge && !automaticDisabled) {
      const executeOne = async (entry: (typeof judgeMetricsToRun)[number]) => {
        const res = await this.runMetricSafe(
          entry.id,
          () =>
            executePrebuiltScorer(
              entry.id,
              entry.build(judge.model),
              judgeInput,
              judgeOutput,
              params.groundTruth,
            ),
          entry.fallback,
        );
        details[entry.id] = res;
      };

      if (judge.resolved?.isLocal) {
        // Local MLX judge calls are serialized + spaced by the throttle gate so
        // concurrent background evaluations cannot pile onto the GPU.
        for (const entry of judgeMetricsToRun) {
          await this.runLocalJudgeGate(() => executeOne(entry));
        }
      } else {
        await Promise.all(judgeMetricsToRun.map(executeOne));
      }
    } else {
      const reason = automaticDisabled
        ? "Skipped: background evaluations disabled (EVAL_BACKGROUND_ENABLED=false)"
        : "Skipped: no LLM judge model configured";
      for (const entry of judgeMetricsToRun) {
        if (automaticDisabled) this.resourceStats.skippedBackgroundMetrics += 1;
        details[entry.id] = {
          score: entry.fallback,
          reason,
          info: {
            metric: entry.id,
            polarity: getMetricPolarity(entry.id),
            skipped: true,
            ...(automaticDisabled ? { reason: "background-evals-disabled" } : {}),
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

    const record: MatrixEvalRunRecord = {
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
      if (this.mastra) {
        await persistEvalRecordToMastraStore(this.mastra, record);
      } else {
        // Offline fallback only when no Mastra storage is attached.
        unshiftBounded(this.records, record, MAX_EVAL_RECORDS);
      }
    }
    return record;
  }

  /**
   * Batch Evaluation Dataset Pipeline powered by native `@mastra/core/evals` `runEvals()`.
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
      .filter(
        (r): r is EvalBatchItemResult & { evaluation: MatrixEvalRunRecord } =>
          r.status === "completed" && Boolean(r.evaluation),
      )
      .map((r) => r.evaluation);
    const failedItems = results.filter((r) => r.status === "failed").length;
    const averages = computeEvalAverages(completedRecords);

    let thresholdResults: EvalBatchThresholdResult[] | undefined;
    if (params.thresholds && Object.keys(params.thresholds).length > 0) {
      thresholdResults = Object.entries(params.thresholds).map(([metric, threshold]) => {
        const polarity = getMetricPolarity(metric);
        const avgValue = (averages as Record<string, number | undefined>)[metric];
        const averageScore = typeof avgValue === "number" ? avgValue : 0;
        const passed =
          avgValue !== undefined &&
          (polarity === "higher-is-better" ? averageScore >= threshold : averageScore <= threshold);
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
      failedItems > 0 || thresholdResults?.some((t) => !t.passed)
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
  // Native Mastra Scorers Registration (`Mastra.addScorer`, `Agent({ scorers })`)
  // -------------------------------------------------------------------------

  private get sharedScorers() {
    return {
      completenessScorer: this.completenessScorer,
      defaultToneScorer: this.defaultToneScorer,
    };
  }

  getRegisteredScorers(): Record<string, MastraScorer<any, any, any, any>> {
    const judge = this.resolveJudge();
    const out: Record<string, MastraScorer<any, any, any, any>> = {};
    for (const entry of buildMatrixScorerRegistry(this.sharedScorers)) {
      const scorer = entry.build(judge?.model);
      if (scorer) {
        out[entry.key] = scorer;
      }
    }
    return out;
  }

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
   * `ScoringSamplingConfig`. Uses fast zero-LLM-cost code/custom scorers for
   * live agent execution so local MLX turns are never stalled by background judge calls.
   */
  buildAgentScorers(samplingRate = 0): MastraScorers {
    const clampedRate = Number.isFinite(samplingRate) ? Math.max(0, Math.min(1, samplingRate)) : 0;
    const sampling: ScoringSamplingConfig =
      clampedRate > 0 ? { type: "ratio", rate: clampedRate } : { type: "none" };

    return {
      completeness: { scorer: this.completenessScorer, sampling },
      toneConsistency: { scorer: this.defaultToneScorer, sampling },
      responseConciseness: { scorer: createResponseConcisenessScorer(), sampling },
      codeBlockValidity: { scorer: createCodeBlockValidityScorer(), sampling },
    };
  }

  listScorers(): RegisteredScorerInfo[] {
    if (this.cachedScorersList) {
      return [...this.cachedScorersList];
    }
    const judge = this.resolveJudge();
    const list = buildMatrixScorerRegistry(this.sharedScorers).map((entry) => {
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
      const registry = buildMatrixScorerRegistry(this.sharedScorers, {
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

    // Scheduling happens inside the guarded language model at each inference.
    const raw = await execute();

    const score = clamp01(typeof raw?.score === "number" ? raw.score : 0);
    const reason =
      typeof raw?.reason === "string" && raw.reason.trim() ? raw.reason.trim() : undefined;

    return {
      scorerId: matchedScorer.id,
      scorerKey: matchedKey,
      scorerName: matchedScorer.name,
      score,
      ...(reason ? { reason } : {}),
      ...(raw?.preprocessStepResult !== undefined
        ? { preprocessStepResult: raw.preprocessStepResult }
        : {}),
      ...(raw?.analyzeStepResult !== undefined ? { analyzeStepResult: raw.analyzeStepResult } : {}),
      durationMs: Date.now() - startedAt,
    };
  }

  async getSummary(limit = 30): Promise<MatrixEvalSummary> {
    const clampedLimit = Math.min(Math.max(limit, 1), MAX_EVAL_RECORDS);
    const combined = this.mastra
      ? await loadPersistedEvalRecords(this.mastra, MAX_EVAL_RECORDS)
      : this.records;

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
      averages: computeEvalAverages(combined),
      recent: combined.slice(0, clampedLimit),
    };
  }
}
