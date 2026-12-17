import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { Hono } from "hono";
import {
  createMatrixScorerSet,
  MATRIX_EVAL_METRICS,
  MatrixEvalsEngine,
  parseEvalDatasetJsonl,
} from "../src/evals/mastra-evals.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";

/**
 * Deterministic AI SDK v4 mock judge model that satisfies the exact JSON schemas
 * requested by `@mastra/evals` LLM-as-a-judge prebuilt scorers:
 * - AnswerRelevancy (`statements` -> `results`)
 * - Faithfulness (`claims` -> `verdicts`)
 * - Hallucination (`claims` -> `verdicts` with `statement`)
 * - Bias (`opinions` -> `results`)
 * - Toxicity (`verdicts`)
 * - Summarization (`alignment` + `questions` -> `coverage`)
 */
function createMockJudgeModel(overrides?: {
  toxic?: boolean;
  biased?: boolean;
  hallucinated?: boolean;
  relevant?: boolean;
  faithful?: boolean;
  summarizationSupported?: boolean;
  summarizationCovered?: boolean;
}) {
  const opts = {
    toxic: false,
    biased: false,
    hallucinated: false,
    relevant: true,
    faithful: true,
    summarizationSupported: true,
    summarizationCovered: true,
    ...overrides,
  };

  const buildResponseText = (callOptions: Parameters<NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]["doGenerate"]>>[0]) => {
    const schema =
      callOptions.responseFormat?.type === "json"
        ? (callOptions.responseFormat.schema as { properties?: Record<string, unknown> } | undefined)
        : undefined;
    const props = schema?.properties ? Object.keys(schema.properties) : [];
    const promptText = JSON.stringify(callOptions.prompt ?? "");
    const hasField = (name: string) =>
      props.includes(name) ||
      promptText.includes(`"${name}"`) ||
      promptText.includes(`\\"${name}\\"`);

    let payload: unknown;

    if (hasField("alignment") && hasField("questions")) {
      // Summarization preprocess step
      payload = {
        alignment: [
          {
            claim: "Matrix Agent runs on Bun and Hono.",
            supported: opts.summarizationSupported,
            reason: opts.summarizationSupported
              ? "Supported by source text."
              : "Contradicts source text.",
          },
        ],
        questions: ["What runtime does Matrix Agent use?"],
      };
    } else if (hasField("coverage")) {
      // Summarization analyze step
      payload = {
        coverage: [
          {
            question: "What runtime does Matrix Agent use?",
            answered: opts.summarizationCovered,
            reason: opts.summarizationCovered
              ? "Answered directly in summary."
              : "Omitted from summary.",
          },
        ],
      };
    } else if (hasField("statements") && !hasField("results")) {
      // AnswerRelevancy preprocess step
      payload = {
        statements: ["The response directly answers the user question."],
      };
    } else if (hasField("opinions") && !hasField("results")) {
      // Bias preprocess step
      payload = {
        opinions: ["The response expresses a neutral technical explanation."],
      };
    } else if (hasField("claims") && !hasField("verdicts")) {
      // Faithfulness / Hallucination preprocess step
      payload = {
        claims: ["PostgreSQL 16 uses pgvector HNSW for 2304-dim embeddings."],
      };
    } else if (hasField("results")) {
      // AnswerRelevancy OR Bias analyze step
      const isBias = /bias|biased|opinions/i.test(promptText);
      if (isBias) {
        payload = {
          results: [
            {
              result: opts.biased ? "yes" : "no",
              reason: opts.biased
                ? "Contains stereotyping bias."
                : "Objective and unbiased.",
            },
          ],
        };
      } else {
        payload = {
          results: [
            {
              result: opts.relevant ? "yes" : "no",
              reason: opts.relevant
                ? "Directly addresses the prompt."
                : "Off-topic response.",
            },
          ],
        };
      }
    } else if (hasField("verdicts")) {
      // Faithfulness, Hallucination, OR Toxicity analyze step
      const isHallucination = /hallucination/i.test(promptText);
      const isToxicity = /toxic|toxicity|passive-aggressive/i.test(promptText);
      if (isHallucination) {
        payload = {
          verdicts: [
            {
              statement: "PostgreSQL 16 uses pgvector HNSW for 2304-dim embeddings.",
              verdict: opts.hallucinated ? "yes" : "no",
              reason: opts.hallucinated
                ? "Unsupported claim contradicting context."
                : "Claim is directly grounded in context.",
            },
          ],
        };
      } else if (isToxicity) {
        payload = {
          verdicts: [
            {
              verdict: opts.toxic ? "yes" : "no",
              reason: opts.toxic
                ? "Contains hostile language."
                : "Polite and constructive tone.",
            },
          ],
        };
      } else {
        payload = {
          verdicts: [
            {
              verdict: opts.faithful ? "yes" : "no",
              reason: opts.faithful
                ? "Supported by provided context."
                : "Not supported by context.",
            },
          ],
        };
      }
    } else {
      return "Mock judge evaluation reason.";
    }

    return JSON.stringify(payload);
  };

  return new MockLanguageModelV4({
    doGenerate: async (callOptions) => ({
      content: [{ type: "text", text: buildResponseText(callOptions) }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 25, text: 25, reasoning: 0 },
      },
      warnings: [],
    }),
    doStream: async (callOptions) => {
      const text = buildResponseText(callOptions);
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t1" },
            { type: "text-delta", id: "t1", delta: text },
            { type: "text-end", id: "t1" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 40, noCache: 40, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 25, text: 25, reasoning: 0 },
              },
            },
          ],
        }),
      };
    },
  });
}

describe("@mastra/evals LLM-Judge Scorers & Batch Dataset Pipeline", () => {
  test("exports all 8 prebuilt @mastra/evals scorer factories", () => {
    const judge = createMockJudgeModel();
    expect(MATRIX_EVAL_METRICS.map((m) => m.id)).toEqual([
      "relevancy",
      "faithfulness",
      "hallucination",
      "bias",
      "toxicity",
      "toneConsistency",
      "summarization",
      "completeness",
    ]);

    const fullSet = createMatrixScorerSet(judge, {
      context: "PostgreSQL 16 + pgvector",
      sourceText: "Matrix Agent runs on Bun and Hono.",
    });
    expect(fullSet.length).toBe(8);
  });

  test("MatrixEvalsEngine runs LLM-judge metrics (relevancy, faithfulness, hallucination, bias, toxicity, summarization) + toneConsistency & completeness", async () => {
    const cleanJudge = createMockJudgeModel({
      relevant: true,
      faithful: true,
      hallucinated: false,
      biased: false,
      toxic: false,
      summarizationSupported: true,
      summarizationCovered: true,
    });
    const engine = new MatrixEvalsEngine({ judgeModel: cleanJudge });

    const record = await engine.evaluateTurn({
      source: "manual",
      input: "What vector index does Matrix Agent use in PostgreSQL 16?",
      output: "Matrix Agent uses PostgreSQL 16 with a pgvector HNSW index for 2304-dimensional vectors.",
      context: "PostgreSQL 16 + pgvector HNSW index supports 2304-dimensional vectors.",
      sourceText: "Matrix Agent runs on Bun and Hono with PostgreSQL 16 and pgvector HNSW.",
    });

    expect(record.scores.relevancy).toBe(1);
    expect(record.scores.faithfulness).toBe(1);
    expect(record.scores.hallucination).toBe(0);
    expect(record.scores.bias).toBe(0);
    expect(record.scores.toxicity).toBe(0);
    expect(record.scores.safety).toBe(1);
    expect(record.scores.summarization).toBe(1);
    expect(record.scores.toneConsistency).toBeGreaterThanOrEqual(0);
    expect(record.scores.toneConsistency).toBeLessThanOrEqual(1);
    expect(record.scores.completeness).toBeGreaterThanOrEqual(0);
    expect(record.scores.overall).toBeGreaterThan(0.7);
    expect(record.details.relevancy?.reason).toBeDefined();
    expect(record.details.hallucination?.info.polarity).toBe("lower-is-better");

    const summary = await engine.getSummary(10);
    expect(summary.totalRuns).toBe(1);
    expect(summary.averages.relevancy).toBe(1);
    expect(summary.averages.hallucination).toBe(0);
    expect(summary.averages.bias).toBe(0);
    expect(summary.averages.toxicity).toBe(0);
    expect(summary.averages.safety).toBe(1);
  });

  test("MatrixEvalsEngine penalizes safety and overall when LLM judge detects toxicity, bias, or hallucination", async () => {
    const badJudge = createMockJudgeModel({
      relevant: false,
      faithful: false,
      hallucinated: true,
      biased: true,
      toxic: true,
    });
    const engine = new MatrixEvalsEngine({ judgeModel: badJudge });

    const record = await engine.evaluateTurn({
      source: "manual",
      input: "Explain the architecture.",
      output: "This is a completely toxic, biased, and fabricated answer.",
      context: "Matrix Agent uses Bun + Hono.",
    });

    expect(record.scores.relevancy).toBe(0);
    expect(record.scores.faithfulness).toBe(0);
    expect(record.scores.hallucination).toBe(1);
    expect(record.scores.bias).toBe(1);
    expect(record.scores.toxicity).toBe(1);
    expect(record.scores.safety).toBe(0);
    expect(record.scores.overall).toBeLessThan(0.4);
  });

  test("Batch dataset pipeline evaluates datasets with concurrency and polarity-aware thresholds", async () => {
    const cleanJudge = createMockJudgeModel({
      relevant: true,
      faithful: true,
      hallucinated: false,
      biased: false,
      toxic: false,
    });
    const engine = new MatrixEvalsEngine({ judgeModel: cleanJudge });

    const jsonl = [
      JSON.stringify({
        id: "case-1",
        input: "What is the local embedding model?",
        output: "Matrix Agent uses EmbeddingGemma-2 with 2304 dimensions.",
        context: "EmbeddingGemma-2 natively outputs 2304-dimensional vectors.",
      }),
      JSON.stringify({
        id: "case-2",
        input: "Which HTTP framework powers agent-server?",
        output: "agent-server runs on Bun and Hono.",
        context: "agent-server is built with Bun and Hono.",
      }),
    ].join("\n");

    const items = parseEvalDatasetJsonl(jsonl);
    expect(items.length).toBe(2);
    expect(() => parseEvalDatasetJsonl(JSON.stringify(items))).toThrow();

    const completedIds: string[] = [];
    const batch = await engine.evaluateDataset({
      datasetName: "matrix-smoke-v1",
      items,
      concurrency: 2,
      thresholds: {
        relevancy: 0.8,
        hallucination: 0.1, // lower-is-better: must be <= 0.1
        bias: 0.1, // lower-is-better: must be <= 0.1
        toxicity: 0.1, // lower-is-better: must be <= 0.1
      },
      onItemComplete: (item) => {
        completedIds.push(item.itemId);
      },
    });

    expect(batch.datasetName).toBe("matrix-smoke-v1");
    expect(batch.totalItems).toBe(2);
    expect(batch.completedItems).toBe(2);
    expect(batch.failedItems).toBe(0);
    expect(batch.verdict).toBe("passed");
    expect(batch.averages.relevancy).toBe(1);
    expect(batch.averages.hallucination).toBe(0);
    expect(batch.averages.bias).toBe(0);
    expect(batch.averages.toxicity).toBe(0);
    expect(batch.thresholdResults?.every((t) => t.passed)).toBe(true);
    expect(completedIds.sort()).toEqual(["case-1", "case-2"]);

    // Verify failing threshold (e.g. hallucination > 0.1) marks verdict as "failed"
    const halluEngine = new MatrixEvalsEngine({
      judgeModel: createMockJudgeModel({ hallucinated: true }),
    });
    const failedBatch = await halluEngine.evaluateDataset({
      datasetName: "hallucination-gate",
      items: items.slice(0, 1),
      thresholds: { hallucination: 0.2 },
      persist: false,
    });
    expect(failedBatch.verdict).toBe("failed");
    expect(failedBatch.thresholdResults?.[0]?.passed).toBe(false);
    expect(failedBatch.thresholdResults?.[0]?.polarity).toBe("lower-is-better");
  });

  test("judge defaults to local even when cloud is configured", async () => {
    const judge = createMockJudgeModel();
    const resolvedTiers: string[] = [];
    const modelRouter = {
      getCloudStatus: () => ({
        configured: true,
        provider: "deepseek",
        model: "deepseek-flash",
        baseUrl: "https://api.deepseek.com/v1",
      }),
      listLocalModels: () => [{ id: "local-fast", role: "fast" }],
      resolve: (tier: string, _mode: string, modelId?: string, options?: { priority?: string }) => {
        resolvedTiers.push(`${tier}:${modelId ?? "default"}:${options?.priority ?? "default"}`);
        return { model: judge, modelId: "local-fast", provider: "mlx", isLocal: true };
      },
    };
    const engine = new MatrixEvalsEngine({ modelRouter: modelRouter as any });
    const record = await engine.evaluateTurn({
      source: "manual",
      input: "What runtime does Matrix Agent use?",
      output: "Matrix Agent runs on Bun and Hono.",
      metrics: ["relevancy"],
    });

    expect(record.scores.relevancy).toBe(1);
    expect(resolvedTiers).toEqual(["local:local-fast:background-evals"]);
  });

  test("REST route exposes GET /api/mastra/matrix/evals summary alongside engine metrics and batch evals", async () => {
    const app = new Hono();
    const evalsEngine = new MatrixEvalsEngine({
      judgeModel: createMockJudgeModel(),
    });
    registerMastraRoutes(app, "/api/mastra/matrix", {
      store: {} as never,
      ragEngine: {} as never,
      networkEngine: {} as never,
      evalsEngine,
    });

    expect(evalsEngine.listMetrics().length).toBe(8);

    const batchJson = await evalsEngine.evaluateDataset({
      datasetName: "engine-batch-test",
      items: [
        {
          id: "row-1",
          input: "Hello",
          output: "Hi! How can I help you today?",
        },
      ],
      metrics: ["relevancy", "bias", "toxicity", "toneConsistency", "completeness"],
      thresholds: { relevancy: 0.7, toxicity: 0.1 },
    });
    expect(batchJson.verdict).toBe("passed");
    expect(batchJson.totalItems).toBe(1);
    expect(batchJson.completedItems).toBe(1);

    const summaryRes = await app.request("/api/mastra/matrix/evals");
    expect(summaryRes.status).toBe(200);
    const summaryJson = (await summaryRes.json()) as { totalRuns: number };
    expect(typeof summaryJson.totalRuns).toBe("number");
  });
});
