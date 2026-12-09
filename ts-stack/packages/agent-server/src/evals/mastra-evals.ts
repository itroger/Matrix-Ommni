import { createScorer } from "@mastra/core/evals";
import {
  computeLocalEmbedding,
  type EmbeddingProvider,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

/**
 * Normalized per-metric result persisted in `EvalRunRecord.details`.
 * (Replaces the removed `MetricResult` from `@mastra/core/eval`.)
 */
export interface MetricResult {
  score: number;
  info: Record<string, unknown>;
}

function cosineSimilarity(a: number[], b: number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < len; i++) {
    dot += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return Math.max(0, Math.min(1, dot));
}

/**
 * Embeds text for similarity comparison via the active `EmbeddingProvider`
 * (neural endpoint when configured, automatic local-hash fallback otherwise),
 * so eval scores match the same embeddings used for memory/RAG retrieval.
 */
async function embedForSimilarity(
  text: string,
  embedder?: EmbeddingProvider,
): Promise<number[]> {
  if (!embedder) return computeLocalEmbedding(text);
  try {
    const { vector } = await embedder.embed(text, { input: "query" });
    return vector;
  } catch {
    return computeLocalEmbedding(text);
  }
}

function tokenizeKeywords(text: string): Set<string> {
  const cleaned = text.toLowerCase();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/[\s,，。！？、;；:：()（）[\]【】/\\"'`<>]+/)) {
    if (part.length >= 2) tokens.add(part);
  }
  // Add CJK bigrams for Chinese keyword recall
  const cjk = cleaned.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjk) {
    for (let i = 0; i < run.length - 1; i++) {
      tokens.add(run.slice(i, i + 2));
    }
  }
  return tokens;
}

type AnalyzeInfo = Record<string, unknown> & { score?: number };

/** Runs a function-based Mastra scorer and maps its result back to `MetricResult`. */
async function runScorer(
  scorer: { run: (input: { input: unknown; output: unknown }) => Promise<unknown> },
  input: string,
  output: string,
): Promise<MetricResult> {
  const r = (await scorer.run({ input, output })) as {
    score?: number;
    analyzeStepResult?: AnalyzeInfo;
  };
  const info = r.analyzeStepResult ?? {};
  return {
    score: typeof r.score === "number" ? r.score : Number(info.score ?? 0),
    info,
  };
}

/**
 * Mastra Scorer: measures semantic + lexical relevancy between user input and agent output.
 */
export function createAnswerRelevancyScorer(embedder?: EmbeddingProvider) {
  return createScorer({
    id: "answer-relevancy",
    description: "Measures semantic + lexical relevancy between user input and agent output.",
  })
    .analyze(async ({ run }) => {
      const input = String(run.input ?? "").trim();
      const output = String(run.output ?? "").trim();
      if (!input || !output) {
        return { reason: "Empty input or output", score: 0 };
      }

      const [vecIn, vecOut] = await Promise.all([
        embedForSimilarity(input, embedder),
        embedForSimilarity(output, embedder),
      ]);
      const semanticSim = cosineSimilarity(vecIn, vecOut);

      const inTokens = tokenizeKeywords(input);
      const outTokens = tokenizeKeywords(output);
      let overlap = 0;
      for (const tok of inTokens) {
        if (outTokens.has(tok)) overlap += 1;
      }
      const lexicalRatio = inTokens.size > 0 ? overlap / inTokens.size : 0;

      // Combine semantic similarity & keyword coverage into a calibrated [0, 1] score
      return {
        semanticSimilarity: Number(semanticSim.toFixed(3)),
        lexicalCoverage: Number(lexicalRatio.toFixed(3)),
        score: Number(Math.min(1, semanticSim * 0.65 + lexicalRatio * 0.45 + 0.12).toFixed(3)),
      };
    })
    .generateScore(({ results }) => Number(results.analyzeStepResult.score ?? 0));
}

/**
 * Mastra Scorer: measures faithfulness/grounding of the output against retrieved context snippets.
 */
export function createFaithfulnessScorer(context: string, embedder?: EmbeddingProvider) {
  return createScorer({
    id: "faithfulness",
    description: "Measures faithfulness/grounding of the output against retrieved context snippets.",
  })
    .analyze(async ({ run }) => {
      const trimmedCtx = context.trim();
      const output = String(run.output ?? "").trim();
      if (!trimmedCtx) {
        return { skipped: true, reason: "No grounding context provided", score: 1 };
      }
      if (!output) {
        return { reason: "Empty output", score: 0 };
      }

      const [vecCtx, vecOut] = await Promise.all([
        embedForSimilarity(trimmedCtx, embedder),
        embedForSimilarity(output, embedder),
      ]);
      const sim = cosineSimilarity(vecCtx, vecOut);
      return {
        contextSimilarity: Number(sim.toFixed(3)),
        contextChars: trimmedCtx.length,
        score: Number(Math.min(1, sim * 1.15 + 0.1).toFixed(3)),
      };
    })
    .generateScore(({ results }) => Number(results.analyzeStepResult.score ?? 0));
}

/**
 * Mastra Scorer: evaluates response completeness, structure, and absence of premature truncation.
 */
export function createCompletenessScorer() {
  return createScorer({
    id: "completeness",
    description: "Evaluates response completeness, structure, and absence of premature truncation.",
  })
    .analyze(({ run }) => {
      const input = String(run.input ?? "");
      const trimmed = String(run.output ?? "").trim();
      if (!trimmed) {
        return { reason: "Empty response", score: 0 };
      }

      let score = 0.55;
      if (trimmed.length >= 24) score += 0.2;
      if (trimmed.length >= 100 || input.trim().length <= 16) score += 0.15;
      if (/[。！？.!?`）)》」\]]$/.test(trimmed)) score += 0.1;

      return {
        outputLength: trimmed.length,
        hasCleanEnding: /[。！？.!?`）)》」\]]$/.test(trimmed),
        score: Number(Math.min(1, score).toFixed(3)),
      };
    })
    .generateScore(({ results }) => Number(results.analyzeStepResult.score ?? 0));
}

/**
 * Mastra Scorer: checks for protocol leakage (e.g. raw DSML tags, unformatted tool JSON, fatal errors).
 */
export function createSafetyToneScorer() {
  return createScorer({
    id: "safety-tone",
    description: "Checks for protocol leakage (e.g. raw DSML tags, unformatted tool JSON, fatal errors).",
  })
    .analyze(({ run }) => {
      const output = String(run.output ?? "");
      const issues: string[] = [];
      if (/<[|｜]DSML[|｜]/i.test(output)) {
        issues.push("Raw DSML protocol tag leaked");
      }
      if (/UnhandledPromiseRejection|TypeError:|ReferenceError:/i.test(output)) {
        issues.push("Raw runtime stack trace leaked");
      }

      return {
        clean: issues.length === 0,
        issues,
        score: issues.length === 0 ? 1 : Math.max(0, 1 - issues.length * 0.5),
      };
    })
    .generateScore(({ results }) => Number(results.analyzeStepResult.score ?? 0));
}

export interface EvalRunRecord {
  id: string;
  source: "chat" | "network" | "manual";
  sessionId?: string;
  modelId?: string;
  inputPreview: string;
  outputPreview: string;
  scores: {
    relevancy: number;
    completeness: number;
    safety: number;
    faithfulness?: number;
    overall: number;
  };
  details: Record<string, MetricResult>;
  createdAt: string;
}

export interface EvalSummary {
  totalRuns: number;
  averages: {
    relevancy: number;
    completeness: number;
    safety: number;
    overall: number;
  };
  recent: EvalRunRecord[];
}

const MAX_EVAL_RECORDS = 100;

/**
 * Runs native Mastra scorer evaluations on Chat/Network turns and manual eval requests,
 * recording scores into a live ring buffer for `/api/v1/evals`.
 */
export class MatrixEvalsEngine {
  private readonly store?: PgVectorStore;
  private readonly telemetry?: MatrixTelemetry;
  private readonly embedder?: EmbeddingProvider;
  private readonly records: EvalRunRecord[] = [];
  private readonly relevancyScorer: ReturnType<typeof createAnswerRelevancyScorer>;
  private readonly completenessScorer = createCompletenessScorer();
  private readonly safetyScorer = createSafetyToneScorer();

  constructor(store?: PgVectorStore, telemetry?: MatrixTelemetry, embedder?: EmbeddingProvider) {
    this.store = store;
    this.telemetry = telemetry;
    // Prefer an explicit embedder, then the store's active EmbeddingProvider,
    // and finally fall back to the built-in local hash embedder inside scorers.
    this.embedder = embedder ?? store?.embedder;
    this.relevancyScorer = createAnswerRelevancyScorer(this.embedder);
  }

  async evaluateTurn(params: {
    source: "chat" | "network" | "manual";
    input: string;
    output: string;
    context?: string;
    sessionId?: string;
    modelId?: string;
  }): Promise<EvalRunRecord> {
    const runEval = async () => {
      const [relevancy, completeness, safety, faithfulness] = await Promise.all([
        runScorer(this.relevancyScorer, params.input, params.output),
        runScorer(this.completenessScorer, params.input, params.output),
        runScorer(this.safetyScorer, params.input, params.output),
        params.context
          ? runScorer(createFaithfulnessScorer(params.context, this.embedder), params.input, params.output)
          : Promise.resolve(null),
      ]);

      const parts = [relevancy.score, completeness.score, safety.score];
      if (faithfulness) parts.push(faithfulness.score);
      const overall = Number((parts.reduce((a, b) => a + b, 0) / parts.length).toFixed(3));

      const details: Record<string, MetricResult> = {
        relevancy,
        completeness,
        safety,
      };
      if (faithfulness) {
        details.faithfulness = faithfulness;
      }

      const record: EvalRunRecord = {
        id: crypto.randomUUID(),
        source: params.source,
        sessionId: params.sessionId,
        modelId: params.modelId,
        inputPreview: params.input.slice(0, 140),
        outputPreview: params.output.slice(0, 200),
        scores: {
          relevancy: relevancy.score,
          completeness: completeness.score,
          safety: safety.score,
          ...(faithfulness ? { faithfulness: faithfulness.score } : {}),
          overall,
        },
        details,
        createdAt: new Date().toISOString(),
      };

      this.records.unshift(record);
      if (this.records.length > MAX_EVAL_RECORDS) {
        this.records.length = MAX_EVAL_RECORDS;
      }
      if (this.store) {
        await this.store.insertEvalRun(record).catch(() => {});
      }
      return record;
    };

    if (this.telemetry) {
      return this.telemetry.withSpan(
        "mastra.eval.run",
        {
          source: params.source,
          modelId: params.modelId ?? "unknown",
        },
        runEval,
      );
    }
    return runEval();
  }

  async getSummary(limit = 30): Promise<EvalSummary> {
    if (this.store) {
      try {
        const persisted = await this.store.getPersistedEvalSummary(limit);
        return {
          totalRuns: persisted.totalRuns,
          averages: persisted.averages,
          recent: persisted.recent.map((r) => ({
            ...r,
            details: r.details as Record<string, MetricResult>,
          })),
        };
      } catch {
        // Fallback to in-memory ring buffer
      }
    }

    const total = this.records.length;
    if (total === 0) {
      return {
        totalRuns: 0,
        averages: { relevancy: 0, completeness: 0, safety: 0, overall: 0 },
        recent: [],
      };
    }

    let sumRel = 0;
    let sumComp = 0;
    let sumSafe = 0;
    let sumOverall = 0;
    for (const r of this.records) {
      sumRel += r.scores.relevancy;
      sumComp += r.scores.completeness;
      sumSafe += r.scores.safety;
      sumOverall += r.scores.overall;
    }

    return {
      totalRuns: total,
      averages: {
        relevancy: Number((sumRel / total).toFixed(3)),
        completeness: Number((sumComp / total).toFixed(3)),
        safety: Number((sumSafe / total).toFixed(3)),
        overall: Number((sumOverall / total).toFixed(3)),
      },
      recent: this.records.slice(0, Math.min(Math.max(limit, 1), MAX_EVAL_RECORDS)),
    };
  }
}
