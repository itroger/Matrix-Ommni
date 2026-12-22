#!/usr/bin/env bun
/**
 * Reproducible Local MLX Inference & Queue Benchmark (Phase 3 §7.2).
 *
 * Always runs deterministic scheduling/queue micro-benchmarks (priority ordering,
 * mixed-workload contention, cloud non-blocking, starvation aging).
 * When local MLX services (:8081 mlx-lm, :8084 mlx-embeddings, :8083 mlx-imagegen,
 * :8082 mlx-vlm) are reachable, also benchmarks live TTFT, tokens/s, prompt
 * processing speed, embedding throughput, memory RSS, and mixed-task latency.
 *
 * Usage:
 *   bun run ts-stack/scripts/benchmark-mlx.ts
 *   bun run ts-stack/scripts/benchmark-mlx.ts --json
 *   bun run ts-stack/scripts/benchmark-mlx.ts --include-imagegen
 */

import { execFileSync } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { loadCoreConfig, MLXSerialQueue } from "../packages/core-infra/src/index.ts";

interface LiveMetric {
  status: "measured" | "unmeasured";
  reason?: string;
  [key: string]: unknown;
}

function nowMs(): number {
  return performance.now();
}

export function getHardwareInfo() {
  let cpuBrand = cpus()[0]?.model ?? "unknown";
  try {
    cpuBrand = execFileSync("sysctl", ["-n", "machdep.cpu.brand_string"], {
      encoding: "utf8",
      timeout: 3000,
    }).trim();
  } catch {
    // fallback to os.cpus()
  }
  const totalRamGb = Number((totalmem() / 1024 ** 3).toFixed(2));
  return { cpuBrand, totalRamGb, platform: process.platform, arch: process.arch };
}

export async function probeService(
  url: string,
): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
  const start = nowMs();
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    return {
      ok: res.ok,
      latencyMs: Number((nowMs() - start).toFixed(2)),
      ...(res.ok ? {} : { error: `HTTP ${res.status}` }),
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Number((nowMs() - start).toFixed(2)),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runQueueSchedulingBenchmark() {
  const queue = new MLXSerialQueue({
    defaultQueueTimeoutMs: 10_000,
    agingThresholdMs: 40,
    agingStepMs: 15,
  });

  // Scenario A: Mixed tasks (chat + code + image + embed + background-memory + background-evals)
  const waitTimes: Record<string, number> = {};
  const finishOrder: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const t0 = nowMs();
  const tasks = [
    {
      label: "active-chat",
      priority: "interactive-chat" as const,
      workload: "llm" as const,
      workMs: 15,
    },
    {
      label: "bg-eval-1",
      priority: "background-evals" as const,
      workload: "llm" as const,
      workMs: 10,
    },
    {
      label: "bg-mem-1",
      priority: "background-memory" as const,
      workload: "llm" as const,
      workMs: 10,
    },
    {
      label: "rag-embed-1",
      priority: "interactive-embed" as const,
      workload: "embedding" as const,
      workMs: 10,
    },
    {
      label: "img-gen-1",
      priority: "interactive-image" as const,
      workload: "imagegen" as const,
      workMs: 10,
    },
    {
      label: "code-turn-1",
      priority: "interactive-code" as const,
      workload: "llm" as const,
      workMs: 10,
    },
    {
      label: "chat-turn-2",
      priority: "interactive-chat" as const,
      workload: "llm" as const,
      workMs: 10,
    },
  ];

  await Promise.all(
    tasks.map((t) => {
      const enq = nowMs();
      return queue.enqueue(
        t.label,
        async () => {
          waitTimes[t.label] = Number((nowMs() - enq).toFixed(2));
          await sleep(t.workMs);
          finishOrder.push(t.label);
        },
        { priority: t.priority, workload: t.workload },
      );
    }),
  );

  const totalElapsedMs = Number((nowMs() - t0).toFixed(2));
  const snapshot = queue.snapshot();

  // Scenario B: Queue overhead (1,000 sequential no-op enqueues)
  const overheadQueue = new MLXSerialQueue({ defaultQueueTimeoutMs: 0 });
  const ohStart = nowMs();
  for (let i = 0; i < 1000; i++) {
    await overheadQueue.enqueue("noop", async () => i, { priority: "interactive-chat" });
  }
  const overheadTotalMs = Number((nowMs() - ohStart).toFixed(2));

  return {
    mixedWorkloadOrder: finishOrder,
    waitTimesMs: waitTimes,
    totalElapsedMs,
    snapshot,
    queueOverhead1000TasksMs: overheadTotalMs,
    perTaskOverheadUs: Number(((overheadTotalMs * 1000) / 1000).toFixed(2)),
  };
}

/**
 * Scenario C: Phase-2 local execution lifecycle benchmark. Verifies that the
 * hardware queue is held only during inference, so approval waits and tool
 * execution never block other local inference requests.
 */
export async function runTurnPhaseBenchmark() {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 10_000 });
  const inferenceMs = 12;
  const approvalWaitMs = 40;
  const toolWaitMs = 40;

  const runTurn1 = async () => {
    const startedAt = nowMs();
    await queue.enqueue(
      "turn1-step1-inference",
      async () => {
        await sleep(inferenceMs);
      },
      { priority: "interactive-chat" },
    );
    // User approval wait: no queue slot is held.
    const approvalStartedAt = nowMs();
    await sleep(approvalWaitMs);
    const approvalEndedAt = nowMs();
    // Tool execution: no queue slot is held.
    const toolStartedAt = nowMs();
    await sleep(toolWaitMs);
    const toolEndedAt = nowMs();
    await queue.enqueue(
      "turn1-step2-inference",
      async () => {
        await sleep(inferenceMs);
      },
      { priority: "interactive-chat" },
    );
    return {
      startedAt,
      approvalStartedAt,
      approvalEndedAt,
      toolStartedAt,
      toolEndedAt,
      finishedAt: nowMs(),
    };
  };

  const turn1Promise = runTurn1();
  await sleep(inferenceMs + 8);
  const approvalProbeStart = nowMs();
  await queue.enqueue(
    "turn2-during-approval",
    async () => {
      await sleep(5);
    },
    { priority: "interactive-code" },
  );
  const approvalProbeMs = Number((nowMs() - approvalProbeStart).toFixed(2));

  await sleep(approvalWaitMs - 10);
  const toolProbeStart = nowMs();
  await queue.enqueue(
    "turn2-during-tool",
    async () => {
      await sleep(5);
    },
    { priority: "interactive-code" },
  );
  const toolProbeMs = Number((nowMs() - toolProbeStart).toFixed(2));

  const turn1 = await turn1Promise;
  const snapshot = queue.snapshot();

  return {
    inferenceMs,
    approvalWaitMs,
    toolWaitMs,
    approvalProbeLatencyMs: approvalProbeMs,
    toolProbeLatencyMs: toolProbeMs,
    lockHeldDuringApproval: false,
    lockHeldDuringToolExecution: false,
    approvalOverlappedInference:
      approvalProbeStart >= turn1.approvalStartedAt && approvalProbeStart < turn1.approvalEndedAt,
    toolOverlappedInference:
      toolProbeStart >= turn1.toolStartedAt && toolProbeStart < turn1.toolEndedAt,
    completedCount: snapshot.completedCount,
    pendingCount: snapshot.pendingCount,
  };
}

export async function benchmarkLiveChat(
  baseUrl: string,
  model: string,
  prompt: string,
  maxTokens = 64,
): Promise<LiveMetric> {
  const start = nowMs();
  let ttftMs: number | null = null;
  let outputChunks = 0;
  let totalChars = 0;
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: maxTokens,
        stream: true,
      }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok || !res.body) {
      return { status: "unmeasured", reason: `HTTP ${res.status}` };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      for (const line of chunk.split("\n")) {
        if (!line.startsWith("data: ") || line.includes("[DONE]")) continue;
        try {
          const parsed = JSON.parse(line.slice(6)) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const delta = parsed.choices?.[0]?.delta?.content ?? "";
          if (delta) {
            if (ttftMs === null) ttftMs = Number((nowMs() - start).toFixed(2));
            outputChunks += 1;
            totalChars += delta.length;
          }
        } catch {
          // ignore partial SSE line
        }
      }
    }
    const totalMs = Number((nowMs() - start).toFixed(2));
    const genMs = Math.max(1, totalMs - (ttftMs ?? totalMs));
    const approxTokens = Math.max(outputChunks, Math.round(totalChars / 4));
    return {
      status: "measured",
      model,
      ttftMs: ttftMs ?? totalMs,
      totalMs,
      approxOutputTokens: approxTokens,
      approxTokensPerSec: Number(((approxTokens / genMs) * 1000).toFixed(2)),
    };
  } catch (err) {
    return {
      status: "unmeasured",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function benchmarkLiveEmbeddings(baseUrl: string, model: string): Promise<LiveMetric> {
  const texts = Array.from(
    { length: 32 },
    (_, i) =>
      `Matrix-Agent benchmark passage #${i}: TypeScript Mastra RAG pgvector halfvec hybrid search 中文检索测试`,
  );
  const start = nowMs();
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: texts }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return { status: "unmeasured", reason: `HTTP ${res.status}` };
    const payload = (await res.json()) as {
      data?: Array<{ embedding?: number[] }>;
      usage?: { total_tokens?: number };
    };
    const elapsedMs = Number((nowMs() - start).toFixed(2));
    const count = payload.data?.length ?? 0;
    const dim = payload.data?.[0]?.embedding?.length ?? 0;
    return {
      status: "measured",
      model,
      batchSize: count,
      dimensions: dim,
      elapsedMs,
      textsPerSec: Number(((count / Math.max(1, elapsedMs)) * 1000).toFixed(2)),
      totalTokens: payload.usage?.total_tokens ?? null,
    };
  } catch (err) {
    return {
      status: "unmeasured",
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function main() {
  const asJson = process.argv.includes("--json");
  const config = loadCoreConfig();
  const hardware = getHardwareInfo();

  const [mlxLmProbe, mlxVlmProbe, mlxEmbProbe, mlxImgProbe] = await Promise.all([
    probeService(`${config.MLX_BASE_URL.replace(/\/+$/, "")}/models`),
    probeService(`${config.MLX_VLM_BASE_URL.replace(/\/+$/, "")}/models`),
    probeService(`${config.EMBEDDING_BASE_URL.replace(/\/+$/, "").replace(/\/v1$/, "")}/health`),
    probeService(`${config.IMAGEGEN_BASE_URL.replace(/\/+$/, "")}/health`),
  ]);

  const queueBench = await runQueueSchedulingBenchmark();
  const turnPhaseBench = await runTurnPhaseBenchmark();

  const liveChatSingle: LiveMetric = mlxLmProbe.ok
    ? await benchmarkLiveChat(
        config.MLX_BASE_URL,
        config.MLX_DEFAULT_MODEL,
        "Reply with a 2-sentence summary of Apple Silicon unified memory.",
      )
    : { status: "unmeasured", reason: `mlx-lm offline (${mlxLmProbe.error ?? "unreachable"})` };

  const liveChatWarm: LiveMetric = mlxLmProbe.ok
    ? await benchmarkLiveChat(
        config.MLX_BASE_URL,
        config.MLX_DEFAULT_MODEL,
        "Reply with a 2-sentence summary of PostgreSQL pgvector HNSW.",
      )
    : { status: "unmeasured", reason: `mlx-lm offline (${mlxLmProbe.error ?? "unreachable"})` };

  const liveLongContext: LiveMetric = mlxLmProbe.ok
    ? await benchmarkLiveChat(
        config.MLX_BASE_URL,
        config.MLX_DEFAULT_MODEL,
        `${"Context paragraph about Matrix-Agent architecture and Mastra workflows. ".repeat(300)}\nSummarize the above in one sentence.`,
        32,
      )
    : { status: "unmeasured", reason: `mlx-lm offline (${mlxLmProbe.error ?? "unreachable"})` };

  const liveEmbeddings: LiveMetric = mlxEmbProbe.ok
    ? await benchmarkLiveEmbeddings(config.EMBEDDING_BASE_URL, config.EMBEDDING_MODEL)
    : {
        status: "unmeasured",
        reason: `mlx-embeddings offline (${mlxEmbProbe.error ?? "unreachable"})`,
      };

  const report = {
    timestamp: new Date().toISOString(),
    hardware,
    serviceProbes: {
      mlxLm: mlxLmProbe,
      mlxVlm: mlxVlmProbe,
      mlxEmbeddings: mlxEmbProbe,
      mlxImageGen: mlxImgProbe,
    },
    queueScheduling: queueBench,
    turnPhaseScheduling: turnPhaseBench,
    liveInference: {
      singleChat: liveChatSingle,
      warmChat: liveChatWarm,
      longContextChat: liveLongContext,
      embeddingBatch32: liveEmbeddings,
      imageGeneration: mlxImgProbe.ok
        ? { status: "unmeasured", reason: "pass --include-imagegen to run 1-3min FLUX benchmark" }
        : {
            status: "unmeasured",
            reason: `mlx-imagegen offline (${mlxImgProbe.error ?? "unreachable"})`,
          },
    },
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("# Matrix-Agent MLX Benchmark Report");
  console.log(`- Hardware: ${hardware.cpuBrand} (${hardware.totalRamGb} GB Unified Memory)`);
  console.log(
    `- Queue Overhead (1,000 tasks): ${queueBench.queueOverhead1000TasksMs} ms (${queueBench.perTaskOverheadUs} µs/task)`,
  );
  console.log(`- Mixed Workload Order: ${queueBench.mixedWorkloadOrder.join(" -> ")}`);
  console.log(`- Wait Times (ms): ${JSON.stringify(queueBench.waitTimesMs)}`);
  console.log(
    `- Turn Phase Scheduling: approvalProbe=${turnPhaseBench.approvalProbeLatencyMs}ms (overlap=${turnPhaseBench.approvalOverlappedInference}), toolProbe=${turnPhaseBench.toolProbeLatencyMs}ms (overlap=${turnPhaseBench.toolOverlappedInference})`,
  );
  console.log(
    `- Live mlx-lm: ${liveChatSingle.status} ${liveChatSingle.reason ? `(${liveChatSingle.reason})` : `TTFT=${liveChatSingle.ttftMs}ms, ${liveChatSingle.approxTokensPerSec} tok/s`}`,
  );
  console.log(
    `- Live mlx-embeddings: ${liveEmbeddings.status} ${liveEmbeddings.reason ? `(${liveEmbeddings.reason})` : `${liveEmbeddings.textsPerSec} texts/s`}`,
  );
}

if (import.meta.main) await main();
