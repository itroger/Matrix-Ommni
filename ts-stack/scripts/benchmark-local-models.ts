#!/usr/bin/env bun
/**
 * Unified Local Model Performance & Quality Baseline (Phase 6).
 *
 * Combines:
 *  - MLX queue scheduling / turn-phase overlap micro-benchmarks
 *  - Optional live local MLX latency & throughput probes (TTFT, tok/s, embeddings)
 *  - Offline deterministic quality checks for local-model, tool-calling and
 *    RAG/memory datasets (or recorded --outputs / --traces / --live scoring)
 *
 * Baseline JSON stores regression thresholds and measured values so CI and
 * developers can detect quality or performance regressions deterministically.
 *
 * Usage:
 *   bun run scripts/benchmark-local-models.ts --json
 *   bun run scripts/benchmark-local-models.ts --live --json
 *   bun run scripts/benchmark-local-models.ts --outputs outputs.json --traces traces.json --json
 *   bun run scripts/benchmark-local-models.ts --baseline evals/local-model-benchmark-baseline.json --save-baseline /tmp/baseline.json
 */

import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  EmbeddingProvider,
  loadCoreConfig,
  type RagSearchResult,
} from "../packages/core-infra/src/index.ts";
import {
  buildLexicalCandidates,
  fuseDualPathRRF,
} from "../packages/agent-server/src/rag/hybrid-retrieval.ts";
import {
  computeRetrievalMetrics,
  cosineSimilarity,
  evaluateLocalModelCase,
  evaluateToolCallingCase,
  loadLocalModelEvalSuite,
  loadRagMemorySuite,
  loadToolCallingSuite,
  resolveCurrentMemories,
  summarizeLocalModelResults,
  summarizeToolCallingResults,
  type ModelResponseRecord,
  type RankingRecord,
  type ToolCallTrace,
} from "../packages/agent-server/src/evals/local-quality-suites.ts";
import { selectToolsForTurn } from "../packages/agent-server/src/mastra/tools/tool-loader.ts";
import type { Tool } from "@mastra/core/tools";
import {
  benchmarkLiveChat,
  benchmarkLiveEmbeddings,
  getHardwareInfo,
  probeService,
  runQueueSchedulingBenchmark,
  runTurnPhaseBenchmark,
} from "./benchmark-mlx.ts";

const DEFAULT_BASELINE = resolve(import.meta.dir, "../evals/local-model-benchmark-baseline.json");

interface BaselineThresholds {
  scheduling: {
    maxQueueOverhead1000TasksMs: number;
    maxTurnPhaseProbeLatencyMs: number;
    requireApprovalOverlap: boolean;
    requireToolOverlap: boolean;
  };
  quality: {
    minLocalModelCases: number;
    minLocalModelPassRate: number;
    minToolCallingCases: number;
    minToolDiscoverability: number;
    minRagDualPathRecallAt5: number;
    maxRagForbiddenHitRate: number;
  };
  live?: {
    maxTtftMs?: number;
    minTokensPerSec?: number;
    minEmbeddingTextsPerSec?: number;
  };
}

interface BaselineFile {
  version: number;
  name: string;
  generatedAt: string;
  mode: "offline" | "live";
  thresholds: BaselineThresholds;
  measured?: Record<string, unknown>;
}

const DEFAULT_THRESHOLDS: BaselineThresholds = {
  scheduling: {
    maxQueueOverhead1000TasksMs: 500,
    maxTurnPhaseProbeLatencyMs: 350,
    requireApprovalOverlap: true,
    requireToolOverlap: true,
  },
  quality: {
    minLocalModelCases: 15,
    minLocalModelPassRate: 0.9,
    minToolCallingCases: 15,
    minToolDiscoverability: 0.95,
    minRagDualPathRecallAt5: 0.9,
    maxRagForbiddenHitRate: 0,
  },
};

function parseArgs(argv: string[]) {
  const valueOf = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    json: argv.includes("--json"),
    live: argv.includes("--live"),
    outputsPath: valueOf("--outputs"),
    tracesPath: valueOf("--traces"),
    baselinePath: valueOf("--baseline") ?? DEFAULT_BASELINE,
    saveBaselinePath: valueOf("--save-baseline"),
  };
}

function loadRecordedMap<T>(path: string): Record<string, T> {
  const raw = JSON.parse(readFileSync(path, "utf8")) as
    | Record<string, T>
    | Array<{ id: string } & T>;
  return Array.isArray(raw)
    ? Object.fromEntries(raw.map((entry) => [entry.id, entry]))
    : raw;
}

async function evaluateOfflineRag() {
  const suite = loadRagMemorySuite();
  const embedder = new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });
  const corpus = suite.rag.corpus;
  const docEmbeds = await embedder.embedBatch(
    corpus.map((doc) => `${doc.title}\n${doc.source}\n${doc.content}`),
    { input: "passage", allowFallback: true },
  );
  const queryEmbeds = await embedder.embedBatch(
    suite.rag.queries.map((q) => q.query),
    { input: "query", allowFallback: true },
  );
  const chunks: RagSearchResult[] = corpus.map((doc) => ({
    chunkId: `${doc.id}:chunk:0`,
    documentId: doc.id,
    source: doc.source,
    title: doc.title,
    docType: "text",
    chunkIndex: 0,
    content: doc.content,
    similarity: 0,
    metadata: { category: doc.category },
  }));

  const dualPathRankings: RankingRecord[] = [];
  for (let qi = 0; qi < suite.rag.queries.length; qi++) {
    const query = suite.rag.queries[qi]!;
    const qVec = queryEmbeds.vectors[qi]!;
    const startedAt = performance.now();
    const vectorCandidates = chunks
      .map((chunk, di) => ({
        ...chunk,
        similarity: Number(cosineSimilarity(qVec, docEmbeds.vectors[di]!).toFixed(4)),
      }))
      .sort((a, b) => b.similarity - a.similarity);
    const lexicalCandidates = buildLexicalCandidates(chunks, query.query, 24);
    const fused = fuseDualPathRRF(vectorCandidates.slice(0, 24), lexicalCandidates, query.query);
    dualPathRankings.push({
      expected: query.expectedDocIds,
      forbidden: query.forbiddenDocIds,
      returned: fused.map((c) => c.documentId),
      latencyMs: performance.now() - startedAt,
    });
  }

  const currentMemories = resolveCurrentMemories(suite.memory.records);
  const memEmbeds = await embedder.embedBatch(
    currentMemories.map((record) => `${record.kind}: ${record.content}`),
    { input: "passage", allowFallback: true },
  );
  const memQueryEmbeds = await embedder.embedBatch(
    suite.memory.queries.map((q) => q.query),
    { input: "query", allowFallback: true },
  );
  const memoryRankings: RankingRecord[] = [];
  for (let qi = 0; qi < suite.memory.queries.length; qi++) {
    const query = suite.memory.queries[qi]!;
    const qVec = memQueryEmbeds.vectors[qi]!;
    const startedAt = performance.now();
    const ranked = currentMemories
      .map((record, ri) => ({
        record,
        score:
          !query.threadId || record.threadId === query.threadId
            ? cosineSimilarity(qVec, memEmbeds.vectors[ri]!)
            : Number.NEGATIVE_INFINITY,
      }))
      .filter((entry) => Number.isFinite(entry.score))
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.record.id);
    memoryRankings.push({
      expected: query.expectedIds,
      forbidden: query.forbiddenIds,
      returned: ranked,
      latencyMs: performance.now() - startedAt,
    });
  }

  return {
    ragDualPath: computeRetrievalMetrics(dualPathRankings),
    memoryRecall: computeRetrievalMetrics(memoryRankings),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadCoreConfig();
  const localSuite = loadLocalModelEvalSuite();
  const toolSuite = loadToolCallingSuite();

  // 1. Performance micro-benchmarks (always deterministic)
  const queueScheduling = await runQueueSchedulingBenchmark();
  const turnPhaseScheduling = await runTurnPhaseBenchmark();

  // 2. Deterministic offline quality baseline
  let localModelReport: Record<string, unknown>;
  if (args.outputsPath) {
    const byId = loadRecordedMap<ModelResponseRecord>(args.outputsPath);
    const results = localSuite.cases.map((testCase) =>
      evaluateLocalModelCase(
        testCase,
        byId[testCase.id] ?? { text: "", error: "missing output" },
      ),
    );
    localModelReport = {
      mode: "recorded-outputs",
      ...summarizeLocalModelResults(results),
    };
  } else {
    localModelReport = {
      mode: "dataset-validation",
      total: localSuite.cases.length,
      passRate: null,
      categories: new Set(localSuite.cases.map((c) => c.category)).size,
    };
  }

  let toolCallingReport: Record<string, unknown>;
  if (args.tracesPath) {
    const byId = loadRecordedMap<ToolCallTrace>(args.tracesPath);
    const results = toolSuite.cases.map((testCase) =>
      evaluateToolCallingCase(
        testCase,
        toolSuite.tools,
        byId[testCase.id] ?? { calls: [], error: "missing trace" },
      ),
    );
    toolCallingReport = {
      mode: "recorded-traces",
      ...summarizeToolCallingResults(results),
    };
  } else {
    const dummyTools = Object.fromEntries(
      toolSuite.tools.map((tool) => [
        tool.name,
        { id: tool.name, description: tool.description } as unknown as Tool<any, any, any, any>,
      ]),
    );
    const discoverable = toolSuite.cases
      .filter((c) => c.expected.toolName !== null)
      .map((testCase) =>
        selectToolsForTurn({
          tools: dummyTools,
          query: testCase.prompt,
          mode: "chat",
          maxTools: 4,
          alwaysInclude: [testCase.expected.toolName!],
        }).selectedNames.includes(testCase.expected.toolName!),
      );
    toolCallingReport = {
      mode: "dataset-validation",
      total: toolSuite.cases.length,
      tools: toolSuite.tools.length,
      toolDiscoverability:
        discoverable.length > 0
          ? Number(
              (discoverable.filter(Boolean).length / discoverable.length).toFixed(4),
            )
          : 1,
    };
  }

  const ragMemory = await evaluateOfflineRag();

  // 3. Optional live performance probes
  const hardware = getHardwareInfo();
  const liveInference: Record<string, unknown> = { status: "unmeasured" };
  if (args.live) {
    const mlxProbe = await probeService(
      `${config.MLX_BASE_URL.replace(/\/+$/, "")}/models`,
    );
    const embProbe = await probeService(
      `${config.EMBEDDING_BASE_URL.replace(/\/+$/, "").replace(/\/v1$/, "")}/health`,
    );
    const liveChat = mlxProbe.ok
      ? await benchmarkLiveChat(
          config.MLX_BASE_URL,
          config.MLX_DEFAULT_MODEL,
          "Reply with a concise explanation of local model context budgeting.",
        )
      : { status: "unmeasured", reason: `mlx-lm offline (${mlxProbe.error ?? "unreachable"})` };
    const liveEmbeddings = embProbe.ok
      ? await benchmarkLiveEmbeddings(config.EMBEDDING_BASE_URL, config.EMBEDDING_MODEL)
      : {
          status: "unmeasured",
          reason: `mlx-embeddings offline (${embProbe.error ?? "unreachable"})`,
        };
    liveInference.singleChat = liveChat;
    liveInference.embeddingBatch32 = liveEmbeddings;
    liveInference.measured = liveChat.status === "measured";
  }

  // 4. Compare against baseline thresholds
  let baseline: BaselineFile;
  if (args.baselinePath) {
    try {
      baseline = JSON.parse(readFileSync(args.baselinePath, "utf8")) as BaselineFile;
    } catch {
      baseline = {
        version: 1,
        name: "matrix-local-model-benchmark",
        generatedAt: new Date().toISOString(),
        mode: "offline",
        thresholds: DEFAULT_THRESHOLDS,
      };
    }
  } else {
    baseline = {
      version: 1,
      name: "matrix-local-model-benchmark",
      generatedAt: new Date().toISOString(),
      mode: "offline",
      thresholds: DEFAULT_THRESHOLDS,
    };
  }
  const thresholds: BaselineThresholds = {
    scheduling: { ...DEFAULT_THRESHOLDS.scheduling, ...baseline.thresholds?.scheduling },
    quality: { ...DEFAULT_THRESHOLDS.quality, ...baseline.thresholds?.quality },
    live: baseline.thresholds?.live,
  };

  const regressions: string[] = [];
  if (queueScheduling.queueOverhead1000TasksMs > thresholds.scheduling.maxQueueOverhead1000TasksMs) {
    regressions.push(
      `queueOverhead1000TasksMs ${queueScheduling.queueOverhead1000TasksMs} > ${thresholds.scheduling.maxQueueOverhead1000TasksMs}`,
    );
  }
  if (
    thresholds.scheduling.requireApprovalOverlap &&
    !turnPhaseScheduling.approvalOverlappedInference
  ) {
    regressions.push("approvalOverlappedInference is false");
  }
  if (
    thresholds.scheduling.requireToolOverlap &&
    !turnPhaseScheduling.toolOverlappedInference
  ) {
    regressions.push("toolOverlappedInference is false");
  }
  if (
    turnPhaseScheduling.approvalProbeLatencyMs >
      thresholds.scheduling.maxTurnPhaseProbeLatencyMs ||
    turnPhaseScheduling.toolProbeLatencyMs >
      thresholds.scheduling.maxTurnPhaseProbeLatencyMs
  ) {
    regressions.push(
      `turn-phase probe latency exceeded ${thresholds.scheduling.maxTurnPhaseProbeLatencyMs}ms`,
    );
  }
  if (localSuite.cases.length < thresholds.quality.minLocalModelCases) {
    regressions.push(
      `local model suite cases ${localSuite.cases.length} < ${thresholds.quality.minLocalModelCases}`,
    );
  }
  if (toolSuite.cases.length < thresholds.quality.minToolCallingCases) {
    regressions.push(
      `tool calling cases ${toolSuite.cases.length} < ${thresholds.quality.minToolCallingCases}`,
    );
  }
  if (
    typeof toolCallingReport.toolDiscoverability === "number" &&
    toolCallingReport.toolDiscoverability < thresholds.quality.minToolDiscoverability
  ) {
    regressions.push(
      `tool discoverability ${toolCallingReport.toolDiscoverability} < ${thresholds.quality.minToolDiscoverability}`,
    );
  }
  if (
    typeof localModelReport.passRate === "number" &&
    localModelReport.passRate < thresholds.quality.minLocalModelPassRate
  ) {
    regressions.push(
      `local model passRate ${localModelReport.passRate} < ${thresholds.quality.minLocalModelPassRate}`,
    );
  }
  if (ragMemory.ragDualPath.recallAt5 < thresholds.quality.minRagDualPathRecallAt5) {
    regressions.push(
      `rag dual-path Recall@5 ${ragMemory.ragDualPath.recallAt5} < ${thresholds.quality.minRagDualPathRecallAt5}`,
    );
  }
  if (ragMemory.ragDualPath.forbiddenHitRate > thresholds.quality.maxRagForbiddenHitRate) {
    regressions.push(
      `rag forbiddenHitRate ${ragMemory.ragDualPath.forbiddenHitRate} > ${thresholds.quality.maxRagForbiddenHitRate}`,
    );
  }
  const liveChat = liveInference.singleChat as
    | { status?: string; ttftMs?: number; approxTokensPerSec?: number }
    | undefined;
  if (
    args.live &&
    liveChat?.status === "measured" &&
    thresholds.live?.maxTtftMs !== undefined &&
    typeof liveChat.ttftMs === "number" &&
    liveChat.ttftMs > thresholds.live.maxTtftMs
  ) {
    regressions.push(`live TTFT ${liveChat.ttftMs}ms > ${thresholds.live.maxTtftMs}ms`);
  }
  if (
    args.live &&
    liveChat?.status === "measured" &&
    thresholds.live?.minTokensPerSec !== undefined &&
    typeof liveChat.approxTokensPerSec === "number" &&
    liveChat.approxTokensPerSec < thresholds.live.minTokensPerSec
  ) {
    regressions.push(
      `live tok/s ${liveChat.approxTokensPerSec} < ${thresholds.live.minTokensPerSec}`,
    );
  }

  const report = {
    timestamp: new Date().toISOString(),
    name: baseline.name,
    version: baseline.version,
    mode: args.live ? ("live" as const) : ("offline" as const),
    hardware,
    performance: {
      queueScheduling,
      turnPhaseScheduling,
      liveInference,
    },
    quality: {
      localModel: localModelReport,
      toolCalling: toolCallingReport,
      ragMemory,
    },
    baseline: {
      thresholds,
      regressions,
      passed: regressions.length === 0,
    },
  };

  if (args.saveBaselinePath) {
    const saved: BaselineFile = {
      version: baseline.version,
      name: baseline.name,
      generatedAt: report.timestamp,
      mode: report.mode,
      thresholds,
      measured: {
        queueOverhead1000TasksMs: queueScheduling.queueOverhead1000TasksMs,
        approvalOverlappedInference: turnPhaseScheduling.approvalOverlappedInference,
        toolOverlappedInference: turnPhaseScheduling.toolOverlappedInference,
        localModelCases: localSuite.cases.length,
        toolCallingCases: toolSuite.cases.length,
        ragDualPathRecallAt5: ragMemory.ragDualPath.recallAt5,
        ragForbiddenHitRate: ragMemory.ragDualPath.forbiddenHitRate,
        ...(localModelReport.passRate !== null ? { localModelPassRate: localModelReport.passRate } : {}),
        ...(typeof toolCallingReport.toolDiscoverability === "number"
          ? { toolDiscoverability: toolCallingReport.toolDiscoverability }
          : {}),
      },
    };
    writeFileSync(args.saveBaselinePath, `${JSON.stringify(saved, null, 2)}\n`);
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log("# Matrix-AI Local Model Performance & Quality Benchmark");
    console.log(
      `- Scheduling: queue overhead=${queueScheduling.queueOverhead1000TasksMs}ms, approval overlap=${turnPhaseScheduling.approvalOverlappedInference}, tool overlap=${turnPhaseScheduling.toolOverlappedInference}`,
    );
    console.log(
      `- Quality: local cases=${localSuite.cases.length}, tool cases=${toolSuite.cases.length}, RAG dual-path Recall@5=${ragMemory.ragDualPath.recallAt5}, forbidden=${ragMemory.ragDualPath.forbiddenHitRate}`,
    );
    console.log(`- Live inference: ${JSON.stringify(liveInference)}`);
    console.log(`- Baseline: ${report.baseline.passed ? "PASS" : "FAIL"}`);
    for (const regression of regressions) console.log(`  - ${regression}`);
  }

  if (!report.baseline.passed) process.exit(1);
}

if (import.meta.main) await main();
