import { describe, expect, test } from "bun:test";
import {
  createAnswerRelevancyScorer,
  createCompletenessScorer,
  createFaithfulnessScorer,
  createSafetyToneScorer,
  MatrixEvalsEngine,
} from "../src/evals/mastra-evals.ts";

describe("Mastra Evals Scorers & Engine", () => {
  test("SafetyToneScorer detects DSML protocol tag leakage", async () => {
    const scorer = createSafetyToneScorer();
    const clean = await scorer.run({ input: "hi", output: "你好，这是正常回答。" });
    expect(clean.score).toBe(1);

    const leaked = await scorer.run({
      input: "hi",
      output: "调用工具：<｜DSML｜function_calls>foo",
    });
    expect(leaked.score ?? 0).toBeLessThan(1);
  });

  test("AnswerRelevancy & Completeness scorers score relevant complete responses highly", async () => {
    const rel = createAnswerRelevancyScorer();
    const comp = createCompletenessScorer();

    const relRes = await rel.run({
      input: "Matrix Agent macOS 悬浮窗快捷键是什么",
      output: "Matrix Agent macOS 悬浮窗快捷键是 Option + Space 呼出 Chat 悬浮窗，Option + Shift + Space 呼出 Code 悬浮窗。",
    });
    expect(relRes.score ?? 0).toBeGreaterThan(0.5);

    const compRes = await comp.run({
      input: "介绍一下架构",
      output: "Matrix Agent 采用 Bun + Hono 双核架构，结合 Mastra 与 OpenCode 2.4.6。",
    });
    expect(compRes.score ?? 0).toBeGreaterThanOrEqual(0.8);
  });

  test("Faithfulness scorer grounds against context and MatrixEvalsEngine aggregates averages", async () => {
    const faith = createFaithfulnessScorer("PostgreSQL 16 + pgvector HNSW 索引支持 2304 维向量。");
    const faithRes = await faith.run({
      input: "向量索引是什么",
      output: "系统在 PostgreSQL 16 中使用 pgvector HNSW 索引存储 2304 维向量。",
    });
    expect(faithRes.score ?? 0).toBeGreaterThan(0.5);

    const engine = new MatrixEvalsEngine();
    await engine.evaluateTurn({
      source: "manual",
      input: "测试问题",
      output: "这是一个结构完整且安全无泄漏的测试回答。",
    });
    const summary = await engine.getSummary(10);
    expect(summary.totalRuns).toBe(1);
    expect(summary.averages.safety).toBe(1);
    expect(summary.recent.length).toBe(1);
  });
});
