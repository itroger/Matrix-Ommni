import { describe, expect, test } from "bun:test";
import {
  AnswerRelevancyMetric,
  CompletenessMetric,
  FaithfulnessMetric,
  MatrixEvalsEngine,
  SafetyToneMetric,
} from "../src/evals/mastra-evals.ts";

describe("Mastra Evals Metrics & Engine", () => {
  test("SafetyToneMetric detects DSML protocol tag leakage", async () => {
    const metric = new SafetyToneMetric();
    const clean = await metric.measure("hi", "你好，这是正常回答。");
    expect(clean.score).toBe(1);

    const leaked = await metric.measure("hi", "调用工具：<｜DSML｜function_calls>foo");
    expect(leaked.score).toBeLessThan(1);
  });

  test("AnswerRelevancyMetric & CompletenessMetric score relevant complete responses highly", async () => {
    const rel = new AnswerRelevancyMetric();
    const comp = new CompletenessMetric();

    const relRes = await rel.measure(
      "Matrix Agent macOS 悬浮窗快捷键是什么",
      "Matrix Agent macOS 悬浮窗快捷键是 Option + Space 呼出 Chat 悬浮窗，Option + Shift + Space 呼出 Code 悬浮窗。",
    );
    expect(relRes.score).toBeGreaterThan(0.5);

    const compRes = await comp.measure(
      "介绍一下架构",
      "Matrix Agent 采用 Bun + Hono 双核架构，结合 Mastra 与 OpenCode 2.4.5。",
    );
    expect(compRes.score).toBeGreaterThanOrEqual(0.8);
  });

  test("FaithfulnessMetric grounds against context and MatrixEvalsEngine aggregates averages", async () => {
    const faith = new FaithfulnessMetric("PostgreSQL 16 + pgvector HNSW 索引支持 2304 维向量。");
    const faithRes = await faith.measure(
      "向量索引是什么",
      "系统在 PostgreSQL 16 中使用 pgvector HNSW 索引存储 2304 维向量。",
    );
    expect(faithRes.score).toBeGreaterThan(0.5);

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
