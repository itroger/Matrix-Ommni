#!/usr/bin/env bun
/**
 * Reproducible RAG Retrieval & Long-Term Memory Recall Evaluation (Phase 5).
 *
 * Uses the same 12-category corpus/query dataset file as other local quality
 * suites. By default it runs with the deterministic local hash embedder
 * (`local-fallback`) so CI can detect regressions without model/DB services.
 * Pass `--live` to use the configured neural MLX embeddings server; this does
 * not modify any production RAG or Mastra Memory tables.
 *
 * Usage:
 *   bun run ts-stack/scripts/evaluate-rag-memory.ts --json
 *   bun run ts-stack/scripts/evaluate-rag-memory.ts --live --json
 */

import {
  EmbeddingProvider,
  loadCoreConfig,
  type RagSearchResult,
} from "../packages/core-infra/src/index.ts";
import {
  buildLexicalCandidates,
  fuseDualPathRRF,
  fuseVectorAndLexicalRRF,
} from "../packages/agent-server/src/rag/hybrid-retrieval.ts";
import {
  computeRetrievalMetrics,
  cosineSimilarity,
  loadRagMemorySuite,
  type RankingRecord,
  resolveCurrentMemories,
} from "../packages/agent-server/src/evals/local-quality-suites.ts";

async function main() {
  const argv = process.argv.slice(2);
  const useLive = argv.includes("--live");
  const asJson = argv.includes("--json");
  const config = loadCoreConfig();
  const suite = loadRagMemorySuite();

  const embedder = useLive
    ? new EmbeddingProvider(config)
    : new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });
  const info = embedder.getInfo();

  // ---- RAG ----
  const corpus = suite.rag.corpus;
  const ragDocEmbeds = await embedder.embedBatch(
    corpus.map((doc) => `${doc.title}\n${doc.source}\n${doc.content}`),
    { input: "passage", allowFallback: !useLive },
  );
  const ragQueryEmbeds = await embedder.embedBatch(
    suite.rag.queries.map((query) => query.query),
    { input: "query", allowFallback: !useLive },
  );

  const corpusChunks: RagSearchResult[] = corpus.map((doc) => ({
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
  const ragVectorRankings: RankingRecord[] = [];
  const ragHybridRankings: RankingRecord[] = [];
  const ragDualPathRankings: RankingRecord[] = [];
  for (let qi = 0; qi < suite.rag.queries.length; qi++) {
    const query = suite.rag.queries[qi]!;
    const queryVector = ragQueryEmbeds.vectors[qi]!;
    const t0 = performance.now();
    const candidates: RagSearchResult[] = corpus
      .map((doc, di) => ({
        chunkId: `${doc.id}:chunk:0`,
        documentId: doc.id,
        source: doc.source,
        title: doc.title,
        docType: "text",
        chunkIndex: 0,
        content: doc.content,
        similarity: cosineSimilarity(queryVector, ragDocEmbeds.vectors[di]!),
        metadata: { category: doc.category },
      }))
      .sort((a, b) => b.similarity - a.similarity);
    const vectorLatency = performance.now() - t0;
    const fused = fuseVectorAndLexicalRRF(candidates, query.query);
    const hybridLatency = performance.now() - t0;

    const tDual = performance.now();
    const lexicalCandidates = buildLexicalCandidates(corpusChunks, query.query, 24);
    const dualPath = fuseDualPathRRF(
      candidates.slice(0, 24),
      lexicalCandidates,
      query.query,
    );
    const dualPathLatency = performance.now() - tDual;

    ragVectorRankings.push({
      expected: query.expectedDocIds,
      forbidden: query.forbiddenDocIds,
      returned: candidates.map((c) => c.documentId),
      latencyMs: Number(vectorLatency.toFixed(3)),
    });
    ragHybridRankings.push({
      expected: query.expectedDocIds,
      forbidden: query.forbiddenDocIds,
      returned: fused.map((c) => c.documentId),
      latencyMs: Number(hybridLatency.toFixed(3)),
    });
    ragDualPathRankings.push({
      expected: query.expectedDocIds,
      forbidden: query.forbiddenDocIds,
      returned: dualPath.map((c) => c.documentId),
      latencyMs: Number(dualPathLatency.toFixed(3)),
    });
  }

  // ---- Memory ----
  const currentMemories = resolveCurrentMemories(suite.memory.records);
  const memoryEmbeds = await embedder.embedBatch(
    currentMemories.map((record) => `${record.kind}: ${record.content}`),
    { input: "passage", allowFallback: !useLive },
  );
  const memoryQueryEmbeds = await embedder.embedBatch(
    suite.memory.queries.map((query) => query.query),
    { input: "query", allowFallback: !useLive },
  );
  const memoryRankings: RankingRecord[] = [];
  for (let qi = 0; qi < suite.memory.queries.length; qi++) {
    const query = suite.memory.queries[qi]!;
    const queryVector = memoryQueryEmbeds.vectors[qi]!;
    const t0 = performance.now();
    const ranked = currentMemories
      .map((record, ri) => ({
        record,
        score:
          !query.threadId || record.threadId === query.threadId
            ? cosineSimilarity(queryVector, memoryEmbeds.vectors[ri]!)
            : Number.NEGATIVE_INFINITY,
      }))
      .filter((entry) => Number.isFinite(entry.score))
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.record.id);
    memoryRankings.push({
      expected: query.expectedIds,
      forbidden: query.forbiddenIds,
      returned: ranked,
      latencyMs: Number((performance.now() - t0).toFixed(3)),
    });
  }

  const report = {
    timestamp: new Date().toISOString(),
    suite: suite.name,
    liveMeasured: useLive,
    embedding: {
      mode: info.mode,
      provider: ragDocEmbeds.provider,
      model: ragDocEmbeds.model,
      dimensions: ragDocEmbeds.vectors[0]?.length ?? info.dimensions,
    },
    rag: {
      corpusSize: corpus.length,
      queryCount: suite.rag.queries.length,
      categories: Array.from(new Set(suite.rag.queries.map((q) => q.category))),
      baselineVectorOnly: computeRetrievalMetrics(ragVectorRankings),
      hybridRrfFusion: computeRetrievalMetrics(ragHybridRankings),
      dualPathHybrid: computeRetrievalMetrics(ragDualPathRankings),
    },
    memory: {
      recordCount: suite.memory.records.length,
      currentRecordCount: currentMemories.length,
      queryCount: suite.memory.queries.length,
      recall: computeRetrievalMetrics(memoryRankings),
    },
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`# Matrix-AI RAG & Memory Evaluation (${suite.name})`);
  console.log(
    `- Embedding: ${report.embedding.model} (${report.embedding.mode}, ${report.embedding.dimensions} dims)`,
  );
  console.log(
    `- RAG vector-only: Recall@5=${report.rag.baselineVectorOnly.recallAt5} MRR=${report.rag.baselineVectorOnly.mrr} nDCG@5=${report.rag.baselineVectorOnly.ndcgAt5}`,
  );
  console.log(
    `- RAG hybrid RRF: Recall@5=${report.rag.hybridRrfFusion.recallAt5} MRR=${report.rag.hybridRrfFusion.mrr} nDCG@5=${report.rag.hybridRrfFusion.ndcgAt5}`,
  );
  console.log(
    `- RAG dual-path (dense + independent lexical): Recall@5=${report.rag.dualPathHybrid.recallAt5} MRR=${report.rag.dualPathHybrid.mrr} nDCG@5=${report.rag.dualPathHybrid.ndcgAt5}`,
  );
  console.log(
    `- Memory recall: Recall@5=${report.memory.recall.recallAt5} MRR=${report.memory.recall.mrr} forbiddenHitRate=${report.memory.recall.forbiddenHitRate}`,
  );
}

await main();
