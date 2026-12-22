#!/usr/bin/env bun

/**
 * Reproducible RAG Retrieval & Embedding Evaluation Benchmark (Phase 3 §7.3 & §7.4).
 *
 * Covers all 9 required retrieval categories:
 * 1. Chinese knowledge base (中文知识库)
 * 2. English knowledge base (英文知识库)
 * 3. Mixed Chinese + English (中英文混合文本)
 * 4. TypeScript code (TypeScript 代码)
 * 5. Swift code (Swift 代码)
 * 6. API documentation (API 文档)
 * 7. File paths (文件路径)
 * 8. Function names (函数名)
 * 9. Technical error messages (技术错误信息)
 *
 * Compares:
 *   - Baseline: Pure Dense Vector Retrieval (hybridFusion: false)
 *   - Candidate: Hybrid Vector + Lexical/Code/Path RRF Fusion (hybridFusion: true)
 *
 * Usage:
 *   bun run ts-stack/scripts/benchmark-rag.ts
 *   bun run ts-stack/scripts/benchmark-rag.ts --live   # use configured neural mlx-embeddings endpoint
 *   bun run ts-stack/scripts/benchmark-rag.ts --json
 */

import { fuseVectorAndLexicalRRF } from "../packages/agent-server/src/mastra/rag/hybrid-retrieval.ts";
import {
  EmbeddingProvider,
  loadCoreConfig,
  type RagSearchResult,
} from "../packages/core-infra/src/index.ts";

interface EvalDoc {
  id: string;
  source: string;
  title: string;
  category: string;
  content: string;
}

interface EvalQuery {
  id: string;
  category: string;
  query: string;
  expectedDocIds: string[];
}

const EVAL_CORPUS: EvalDoc[] = [
  {
    id: "doc-zh-1",
    source: "docs/zh/mlx-memory-policy.md",
    title: "Apple Silicon 统一内存管理策略",
    category: "zh-kb",
    content:
      "在 24GB 统一内存的 Apple M4 Pro 上，mlx-lm、mlx-vlm、mlx-embeddings 与 FLUX 3 Klein 图像生成模型必须通过共享资源队列互斥调度，避免同时驻留超大权重导致 Metal OOM 或交换分区抖动。",
  },
  {
    id: "doc-zh-2",
    source: "docs/zh/turn-recovery.md",
    title: "服务端崩溃恢复与消息幂等",
    category: "zh-kb",
    content:
      "客户端发送消息时携带 Idempotency-Key 或 clientRequestId。服务重启后，recoverPendingTurns 会恢复处于 queued 状态的排队消息，并将崩溃时处于 running 的轮次标记为 interrupted。",
  },
  {
    id: "doc-en-1",
    source: "docs/en/pgvector-halfvec.md",
    title: "PostgreSQL pgvector halfvec HNSW Indexing",
    category: "en-kb",
    content:
      "PostgreSQL pgvector limits standard vector HNSW indexes to 2000 dimensions. EmbeddingGemma-2 produces 2304-dimensional vectors, so MatrixPgVector overrides createIndex to store halfvec(2304) which supports up to 4000 dimensions and halves storage footprint.",
  },
  {
    id: "doc-en-2",
    source: "docs/en/sse-reconnect.md",
    title: "SSE Stream Replay and Resync Protocol",
    category: "en-kb",
    content:
      "When an SSE client reconnects with Last-Event-ID after a server restart, the server compares X-Matrix-Server-Instance and emits resyncRequired with resyncReason so clients refresh session state cleanly.",
  },
  {
    id: "doc-mix-1",
    source: "docs/architecture/mastra-first.md",
    title: "Mastra First 架构规范",
    category: "mixed-zh-en",
    content:
      "Matrix-Agent 遵循 Mastra First 原则：优先使用 @mastra/core、@mastra/memory、@mastra/pg、@mastra/hono 和 @mastra/rag 的原生能力，禁止重复实现通用 Agent Loop 或独立 Workflow Engine。",
  },
  {
    id: "doc-mix-2",
    source: "docs/architecture/image-assets.md",
    title: "图片资源引用化与缩略图策略",
    category: "mixed-zh-en",
    content:
      "为避免 1024x1024 PNG Base64 撑爆 PostgreSQL 和 SSE 通道，mlx-imagegen 生成图片后落盘并生成 thumbnailUrl，客户端按需加载 /api/mastra/matrix/assets/:assetId。",
  },
  {
    id: "doc-ts-1",
    source: "ts-stack/packages/core-infra/src/llm/mlx-queue.ts",
    title: "mlx-queue.ts",
    category: "ts-code",
    content:
      "export class MLXSerialQueue { enqueue<T>(label: string, fn: () => Promise<T>, options?: MLXEnqueueOptions): Promise<T> { /* 6-tier priority, aging, queueTimeoutMs, AbortSignal, AsyncLocalStorage re-entrancy */ } }",
  },
  {
    id: "doc-ts-2",
    source: "ts-stack/packages/agent-server/src/memory/mastra-memory.ts",
    title: "mastra-memory.ts",
    category: "ts-code",
    content:
      "export class MatrixTokenLimiter extends TokenLimiterProcessor { override async processLLMRequest(args: ProcessLLMRequestArgs) { /* handles V3 execution-denied and legacy MCP tool-result outputs */ } }",
  },
  {
    id: "doc-swift-1",
    source: "apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/OmniSessionStore.swift",
    title: "OmniSessionStore.swift",
    category: "swift-code",
    content:
      "@MainActor public final class OmniSessionStore: ObservableObject { public func reconnectStream(for sessionId: String) async { /* Swift 6 Strict Concurrency SSE stream management */ } }",
  },
  {
    id: "doc-swift-2",
    source: "apple-stack/Packages/AgentCoreKit/Sources/AgentCoreKit/MarkdownWebBridge.swift",
    title: "MarkdownWebBridge.swift",
    category: "swift-code",
    content:
      "public final class MarkdownWebBridge: NSObject, WKScriptMessageHandler { func pushIncrementalDelta(_ delta: StreamDeltaPayload) { webView?.evaluateJavaScript(script) } }",
  },
  {
    id: "doc-api-1",
    source: "docs/api/assets-api.md",
    title: "Matrix Asset Endpoints",
    category: "api-doc",
    content:
      "GET /api/mastra/matrix/assets/:assetId returns full PNG image bytes. GET /api/mastra/matrix/assets/:assetId/thumb returns a 384px thumbnail. GET /api/mastra/matrix/assets/:assetId/meta returns width, height, and byte size.",
  },
  {
    id: "doc-api-2",
    source: "docs/api/embeddings-api.md",
    title: "Local MLX Embeddings HTTP API",
    category: "api-doc",
    content:
      "POST /v1/embeddings accepts input string or array (max 64 items) and returns L2-normalized vectors. POST /unload releases resident embedding weights and clears MLX cache.",
  },
  {
    id: "doc-path-1",
    source: "ts-stack/packages/agent-server/src/workflows/iterative-research.ts",
    title: "iterative-research.ts",
    category: "file-path",
    content:
      "Defines iterativeResearchWorkflow using createWorkflow and createStep for multi-round research synthesis with Mastra native persistence.",
  },
  {
    id: "doc-path-2",
    source: "infra/scripts/restart-mlx.sh",
    title: "restart-mlx.sh",
    category: "file-path",
    content:
      "Restarts the native MLX Swift text server on port 8081 and verifies generation readiness with a real /v1/chat/completions probe.",
  },
  {
    id: "doc-fn-1",
    source: "ts-stack/packages/agent-server/src/turns/turn-queue.ts",
    title: "turn-queue.ts",
    category: "function-name",
    content:
      "export class SessionTurnQueue { async enqueueDurable(input: DurableEnqueueInput): Promise<DurableEnqueueResult> { /* persists queued user turn before returning HTTP 202 */ } }",
  },
  {
    id: "doc-fn-2",
    source: "ts-stack/packages/agent-server/src/rag/mastra-rag.ts",
    title: "mastra-rag.ts",
    category: "function-name",
    content:
      "async reindexAllEmbeddings(): Promise<{ provider: string; model: string; ragChunksUpdated: number }> refuses to write if the neural embedding endpoint is unreachable.",
  },
  {
    id: "doc-err-1",
    source: "docs/troubleshooting/mlx-errors.md",
    title: "MLX Queue & Metal OOM Troubleshooting",
    category: "error-msg",
    content:
      "Error MLX_QUEUE_TIMEOUT: MLX task timed out after waiting in queue. Also documents Metal OOM 'generation thread died' when prompt-concurrency exceeds unified memory.",
  },
  {
    id: "doc-err-2",
    source: "docs/troubleshooting/token-limiter-errors.md",
    title: "Mastra TokenLimiter V3 Errors",
    category: "error-msg",
    content:
      "TypeError: part.output.value is not iterable occurs in @mastra/core@1.89.0 TokenLimiterProcessor.countPromptMessageTokens when V3 execution-denied outputs appear in prompt history.",
  },
];

const EVAL_QUERIES: EvalQuery[] = [
  {
    id: "q1",
    category: "zh-kb",
    query: "24GB 统一内存如何避免 Metal OOM",
    expectedDocIds: ["doc-zh-1"],
  },
  {
    id: "q2",
    category: "zh-kb",
    query: "服务重启后如何恢复排队消息",
    expectedDocIds: ["doc-zh-2"],
  },
  {
    id: "q3",
    category: "en-kb",
    query: "why halfvec is required for 2304 dimension pgvector index",
    expectedDocIds: ["doc-en-1"],
  },
  {
    id: "q4",
    category: "en-kb",
    query: "SSE Last-Event-ID server restart resync",
    expectedDocIds: ["doc-en-2"],
  },
  {
    id: "q5",
    category: "mixed-zh-en",
    query: "Mastra First 原则 @mastra/rag 原生能力",
    expectedDocIds: ["doc-mix-1"],
  },
  {
    id: "q6",
    category: "mixed-zh-en",
    query: "图片 thumbnailUrl 避免 Base64 撑爆 PostgreSQL",
    expectedDocIds: ["doc-mix-2"],
  },
  {
    id: "q7",
    category: "ts-code",
    query: "MLXSerialQueue AsyncLocalStorage re-entrancy",
    expectedDocIds: ["doc-ts-1"],
  },
  {
    id: "q8",
    category: "ts-code",
    query: "MatrixTokenLimiter processLLMRequest execution-denied",
    expectedDocIds: ["doc-ts-2"],
  },
  {
    id: "q9",
    category: "swift-code",
    query: "OmniSessionStore reconnectStream Swift 6",
    expectedDocIds: ["doc-swift-1"],
  },
  {
    id: "q10",
    category: "swift-code",
    query: "MarkdownWebBridge WKScriptMessageHandler pushIncrementalDelta",
    expectedDocIds: ["doc-swift-2"],
  },
  {
    id: "q11",
    category: "api-doc",
    query: "GET /api/mastra/matrix/assets/:assetId/thumb",
    expectedDocIds: ["doc-api-1"],
  },
  {
    id: "q12",
    category: "api-doc",
    query: "POST /v1/embeddings POST /unload",
    expectedDocIds: ["doc-api-2"],
  },
  {
    id: "q13",
    category: "file-path",
    query: "src/workflows/iterative-research.ts",
    expectedDocIds: ["doc-path-1"],
  },
  {
    id: "q14",
    category: "file-path",
    query: "infra/scripts/restart-mlx.sh",
    expectedDocIds: ["doc-path-2"],
  },
  { id: "q15", category: "function-name", query: "enqueueDurable", expectedDocIds: ["doc-fn-1"] },
  {
    id: "q16",
    category: "function-name",
    query: "reindexAllEmbeddings",
    expectedDocIds: ["doc-fn-2"],
  },
  {
    id: "q17",
    category: "error-msg",
    query: "MLX_QUEUE_TIMEOUT generation thread died",
    expectedDocIds: ["doc-err-1"],
  },
  {
    id: "q18",
    category: "error-msg",
    query: "TypeError: part.output.value is not iterable",
    expectedDocIds: ["doc-err-2"],
  },
];

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

function evaluateRankings(
  rankings: Array<{ expected: string[]; returned: string[]; latencyMs: number }>,
) {
  let recall5Sum = 0;
  let recall10Sum = 0;
  let mrrSum = 0;
  let ndcg5Sum = 0;
  let totalLatencyMs = 0;

  for (const r of rankings) {
    totalLatencyMs += r.latencyMs;
    const exp = new Set(r.expected);
    const top5 = r.returned.slice(0, 5);
    const top10 = r.returned.slice(0, 10);

    const hits5 = top5.filter((id) => exp.has(id)).length;
    const hits10 = top10.filter((id) => exp.has(id)).length;
    recall5Sum += hits5 / Math.max(1, exp.size);
    recall10Sum += hits10 / Math.max(1, exp.size);

    const firstRankIdx = r.returned.findIndex((id) => exp.has(id));
    if (firstRankIdx !== -1) {
      mrrSum += 1 / (firstRankIdx + 1);
    }

    let dcg = 0;
    for (let i = 0; i < top5.length; i++) {
      if (exp.has(top5[i]!)) {
        dcg += 1 / Math.log2(i + 2);
      }
    }
    let idcg = 0;
    for (let i = 0; i < Math.min(exp.size, 5); i++) {
      idcg += 1 / Math.log2(i + 2);
    }
    ndcg5Sum += idcg > 0 ? dcg / idcg : 0;
  }

  const n = Math.max(1, rankings.length);
  return {
    queryCount: n,
    recallAt5: Number((recall5Sum / n).toFixed(4)),
    recallAt10: Number((recall10Sum / n).toFixed(4)),
    mrr: Number((mrrSum / n).toFixed(4)),
    ndcgAt5: Number((ndcg5Sum / n).toFixed(4)),
    avgLatencyMs: Number((totalLatencyMs / n).toFixed(3)),
  };
}

async function main() {
  const useLive = process.argv.includes("--live");
  const asJson = process.argv.includes("--json");
  const config = loadCoreConfig();

  const embedder = useLive
    ? new EmbeddingProvider(config)
    : new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });

  const info = embedder.getInfo();
  const embedStart = performance.now();
  const docEmbeds = await embedder.embedBatch(
    EVAL_CORPUS.map((d) => `${d.title}\n${d.source}\n${d.content}`),
    { input: "passage", allowFallback: !useLive },
  );
  const embedElapsedMs = Number((performance.now() - embedStart).toFixed(2));

  const queryEmbeds = await embedder.embedBatch(
    EVAL_QUERIES.map((q) => q.query),
    { input: "query", allowFallback: !useLive },
  );

  const vectorOnlyRankings: Array<{ expected: string[]; returned: string[]; latencyMs: number }> =
    [];
  const hybridRankings: Array<{ expected: string[]; returned: string[]; latencyMs: number }> = [];

  for (let qi = 0; qi < EVAL_QUERIES.length; qi++) {
    const q = EVAL_QUERIES[qi]!;
    const qVec = queryEmbeds.vectors[qi]!;

    // 1. Pure Vector Baseline
    const tVec = performance.now();
    const candidates: RagSearchResult[] = EVAL_CORPUS.map((doc, di) => ({
      chunkId: `${doc.id}:chunk:0`,
      documentId: doc.id,
      source: doc.source,
      title: doc.title,
      docType: "text",
      chunkIndex: 0,
      content: doc.content,
      similarity: cosineSimilarity(qVec, docEmbeds.vectors[di]!),
      metadata: { category: doc.category },
    })).sort((a, b) => b.similarity - a.similarity);
    const vecLatency = performance.now() - tVec;

    vectorOnlyRankings.push({
      expected: q.expectedDocIds,
      returned: candidates.map((c) => c.documentId),
      latencyMs: vecLatency,
    });

    // 2. Hybrid Vector + Lexical/Code/Path RRF Fusion
    const tHyb = performance.now();
    const fused = fuseVectorAndLexicalRRF(candidates, q.query);
    const hybLatency = performance.now() - tHyb;

    hybridRankings.push({
      expected: q.expectedDocIds,
      returned: fused.map((c) => c.documentId),
      latencyMs: vecLatency + hybLatency,
    });
  }

  const baselineMetrics = evaluateRankings(vectorOnlyRankings);
  const hybridMetrics = evaluateRankings(hybridRankings);

  const report = {
    timestamp: new Date().toISOString(),
    embeddingModel: {
      mode: info.mode,
      provider: docEmbeds.provider,
      model: docEmbeds.model,
      dimensions: docEmbeds.vectors[0]?.length ?? info.dimensions,
      batchEmbed18DocsMs: embedElapsedMs,
      docsPerSec: Number(((EVAL_CORPUS.length / Math.max(0.1, embedElapsedMs)) * 1000).toFixed(1)),
    },
    corpusSize: EVAL_CORPUS.length,
    categories: Array.from(new Set(EVAL_QUERIES.map((q) => q.category))),
    baselineVectorOnly: baselineMetrics,
    hybridRrfFusion: hybridMetrics,
    delta: {
      recallAt5: Number((hybridMetrics.recallAt5 - baselineMetrics.recallAt5).toFixed(4)),
      recallAt10: Number((hybridMetrics.recallAt10 - baselineMetrics.recallAt10).toFixed(4)),
      mrr: Number((hybridMetrics.mrr - baselineMetrics.mrr).toFixed(4)),
      ndcgAt5: Number((hybridMetrics.ndcgAt5 - baselineMetrics.ndcgAt5).toFixed(4)),
    },
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("# Matrix-Agent RAG Retrieval Evaluation Report");
  console.log(
    `- Embedder: ${report.embeddingModel.model} (${report.embeddingModel.mode}, ${report.embeddingModel.dimensions} dims)`,
  );
  console.log(
    `- Corpus: ${report.corpusSize} docs across ${report.categories.length} categories (${report.categories.join(", ")})`,
  );
  console.log(
    `- Baseline (Vector Only): Recall@5=${baselineMetrics.recallAt5}, Recall@10=${baselineMetrics.recallAt10}, MRR=${baselineMetrics.mrr}, nDCG@5=${baselineMetrics.ndcgAt5}, avg=${baselineMetrics.avgLatencyMs}ms`,
  );
  console.log(
    `- Hybrid (Vector + Lexical/Code/Path RRF): Recall@5=${hybridMetrics.recallAt5}, Recall@10=${hybridMetrics.recallAt10}, MRR=${hybridMetrics.mrr}, nDCG@5=${hybridMetrics.ndcgAt5}, avg=${hybridMetrics.avgLatencyMs}ms`,
  );
  console.log(
    `- Delta: Recall@5=${report.delta.recallAt5 >= 0 ? "+" : ""}${report.delta.recallAt5}, MRR=${report.delta.mrr >= 0 ? "+" : ""}${report.delta.mrr}, nDCG@5=${report.delta.ndcgAt5 >= 0 ? "+" : ""}${report.delta.ndcgAt5}`,
  );
}

await main();
