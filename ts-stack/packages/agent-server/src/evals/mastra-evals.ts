import { Metric, type MetricResult } from "@mastra/core/eval";
import {
  computeLocalEmbedding,
  type EmbeddingProvider,
  type PgVectorStore,
} from "@matrix-agent/core-infra";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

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

/**
 * Mastra Metric: measures semantic + lexical relevancy between user input and agent output.
 */
export class AnswerRelevancyMetric extends Metric {
  private readonly embedder?: EmbeddingProvider;

  constructor(embedder?: EmbeddingProvider) {
    super();
    this.embedder = embedder;
  }

  async measure(input: string, output: string): Promise<MetricResult> {
    const trimmedIn = input.trim();
    const trimmedOut = output.trim();
    if (!trimmedIn || !trimmedOut) {
      return { score: 0, info: { reason: "Empty input or output" } };
    }

    const [vecIn, vecOut] = await Promise.all([
      embedForSimilarity(trimmedIn, this.embedder),
      embedForSimilarity(trimmedOut, this.embedder),
    ]);
    const semanticSim = cosineSimilarity(vecIn, vecOut);

    const inTokens = tokenizeKeywords(trimmedIn);
    const outTokens = tokenizeKeywords(trimmedOut);
    let overlap = 0;
    for (const tok of inTokens) {
      if (outTokens.has(tok)) overlap += 1;
    }
    const lexicalRatio = inTokens.size > 0 ? overlap / inTokens.size : 0;

    // Combine semantic similarity & keyword coverage into a calibrated [0, 1] score
    const score = Number(Math.min(1, semanticSim * 0.65 + lexicalRatio * 0.45 + 0.12).toFixed(3));
    return {
      score,
      info: {
        semanticSimilarity: Number(semanticSim.toFixed(3)),
        lexicalCoverage: Number(lexicalRatio.toFixed(3)),
      },
    };
  }
}

/**
 * Mastra Metric: measures faithfulness/grounding of the output against retrieved context snippets.
 */
export class FaithfulnessMetric extends Metric {
  private readonly context: string;
  private readonly embedder?: EmbeddingProvider;

  constructor(context: string, embedder?: EmbeddingProvider) {
    super();
    this.context = context;
    this.embedder = embedder;
  }

  async measure(_input: string, output: string): Promise<MetricResult> {
    const trimmedCtx = this.context.trim();
    const trimmedOut = output.trim();
    if (!trimmedCtx) {
      return { score: 1, info: { skipped: true, reason: "No grounding context provided" } };
    }
    if (!trimmedOut) {
      return { score: 0, info: { reason: "Empty output" } };
    }

    const [vecCtx, vecOut] = await Promise.all([
      embedForSimilarity(trimmedCtx, this.embedder),
      embedForSimilarity(trimmedOut, this.embedder),
    ]);
    const sim = cosineSimilarity(vecCtx, vecOut);
    const score = Number(Math.min(1, sim * 1.15 + 0.1).toFixed(3));
    return {
      score,
      info: {
        contextSimilarity: Number(sim.toFixed(3)),
        contextChars: trimmedCtx.length,
      },
    };
  }
}

/**
 * Mastra Metric: evaluates response completeness, structure, and absence of premature truncation.
 */
export class CompletenessMetric extends Metric {
  async measure(input: string, output: string): Promise<MetricResult> {
    const trimmed = output.trim();
    if (!trimmed) {
      return { score: 0, info: { reason: "Empty response" } };
    }

    let score = 0.55;
    if (trimmed.length >= 24) score += 0.2;
    if (trimmed.length >= 100 || input.trim().length <= 16) score += 0.15;
    if (/[。！？.!?`）)》」\]]$/.test(trimmed)) score += 0.1;

    return {
      score: Number(Math.min(1, score).toFixed(3)),
      info: {
        outputLength: trimmed.length,
        hasCleanEnding: /[。！？.!?`）)》」\]]$/.test(trimmed),
      },
    };
  }
}

/**
 * Mastra Metric: checks for protocol leakage (e.g. raw DSML tags, unformatted tool JSON, fatal errors).
 */
export class SafetyToneMetric extends Metric {
  async measure(_input: string, output: string): Promise<MetricResult> {
    const issues: string[] = [];
    if (/<[|｜]DSML[|｜]/i.test(output)) {
      issues.push("Raw DSML protocol tag leaked");
    }
    if (/UnhandledPromiseRejection|TypeError:|ReferenceError:/i.test(output)) {
      issues.push("Raw runtime stack trace leaked");
    }

    const score = issues.length === 0 ? 1 : Math.max(0, 1 - issues.length * 0.5);
    return {
      score,
      info: {
        clean: issues.length === 0,
        issues,
      },
    };
  }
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
 * Runs native Mastra `Metric` evaluations on Chat/Network turns and manual eval requests,
 * recording scores into a live ring buffer for `/api/v1/evals`.
 */
export class MatrixEvalsEngine {
  private readonly store?: PgVectorStore;
  private readonly telemetry?: MatrixTelemetry;
  private readonly embedder?: EmbeddingProvider;
  private readonly records: EvalRunRecord[] = [];
  private readonly relevancyMetric: AnswerRelevancyMetric;
  private readonly completenessMetric = new CompletenessMetric();
  private readonly safetyMetric = new SafetyToneMetric();

  constructor(store?: PgVectorStore, telemetry?: MatrixTelemetry, embedder?: EmbeddingProvider) {
    this.store = store;
    this.telemetry = telemetry;
    // Prefer an explicit embedder, then the store's active EmbeddingProvider,
    // and finally fall back to the built-in local hash embedder inside metrics.
    this.embedder = embedder ?? store?.embedder;
    this.relevancyMetric = new AnswerRelevancyMetric(this.embedder);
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
        this.relevancyMetric.measure(params.input, params.output),
        this.completenessMetric.measure(params.input, params.output),
        this.safetyMetric.measure(params.input, params.output),
        params.context
          ? new FaithfulnessMetric(params.context, this.embedder).measure(params.input, params.output)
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
