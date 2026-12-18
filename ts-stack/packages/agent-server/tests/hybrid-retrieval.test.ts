import { describe, expect, test } from "bun:test";
import type { RagSearchResult } from "@matrix-agent/core-infra";
import {
  extractQuerySignals,
  fuseDualPathRRF,
  fuseVectorAndLexicalRRF,
  scoreLexicalCandidate,
} from "../src/mastra/rag/hybrid-retrieval.ts";

function makeHit(
  id: string,
  source: string,
  title: string,
  content: string,
  similarity: number,
  documentId = id,
): RagSearchResult {
  return {
    chunkId: id,
    documentId,
    source,
    title,
    docType: "text",
    chunkIndex: 0,
    content,
    similarity,
    metadata: {},
  };
}

describe("RAG hybrid retrieval (vector + lexical/code/path RRF)", () => {
  test("promotes exact file path and code identifier matches over noisy dense vector neighbors", () => {
    const candidates: RagSearchResult[] = [
      makeHit(
        "c1",
        "ts-stack/packages/agent-server/src/workflows/daily-briefing.ts",
        "daily-briefing.ts",
        "Daily briefing workflow collects workspace context and summarizes recent tasks.",
        0.78,
      ),
      makeHit(
        "c2",
        "ts-stack/packages/agent-server/src/workflows/workspace-audit.ts",
        "workspace-audit.ts",
        "Workspace audit workflow scans files and checks git status across repositories.",
        0.76,
      ),
      makeHit(
        "c3",
        "ts-stack/packages/agent-server/src/workflows/iterative-research.ts",
        "iterative-research.ts",
        "Defines iterativeResearchWorkflow with multi-round synthesis steps.",
        0.71,
      ),
    ];

    const fused = fuseVectorAndLexicalRRF(
      candidates,
      "src/workflows/iterative-research.ts iterativeResearchWorkflow",
    );

    expect(fused[0]?.chunkId).toBe("c3");
    const hybridMeta = fused[0]?.metadata.hybrid as { lexicalScore: number } | undefined;
    expect(hybridMeta?.lexicalScore ?? 0).toBeGreaterThan(0.5);
  });

  test("promotes exact error codes and mixed Chinese/English queries", () => {
    const candidates: RagSearchResult[] = [
      makeHit(
        "e1",
        "docs/mlx.md",
        "MLX Overview",
        "Apple Silicon 本地推理服务概览，介绍模型配置与端口规划。",
        0.81,
      ),
      makeHit(
        "e2",
        "docs/mlx-errors.md",
        "MLX Queue Troubleshooting",
        "当任务排队超时会抛出 MLX_QUEUE_TIMEOUT 错误，避免 24GB 统一内存长期阻塞。",
        0.74,
      ),
    ];

    const fused = fuseVectorAndLexicalRRF(candidates, "MLX_QUEUE_TIMEOUT 统一内存排队超时");
    expect(fused[0]?.chunkId).toBe("e2");
  });

  test("deduplicates near-identical chunks from the same document", () => {
    const dupA = makeHit(
      "dup-1",
      "src/a.ts",
      "a.ts",
      "export function enqueueDurable() {}",
      0.85,
      "doc-a",
    );
    const dupB = makeHit(
      "dup-2",
      "src/a.ts",
      "a.ts",
      "export function enqueueDurable() {}",
      0.84,
      "doc-a",
    );
    const other = makeHit(
      "other-1",
      "src/b.ts",
      "b.ts",
      "export function listSessions() {}",
      0.72,
      "doc-b",
    );

    const fused = fuseVectorAndLexicalRRF([dupA, dupB, other], "enqueueDurable");
    expect(fused.map((r) => r.chunkId)).toEqual(["dup-1", "other-1"]);
  });

  test("preserves pure vector order when query has zero lexical overlap", () => {
    const a = makeHit("a", "docs/a.md", "Alpha", "Unrelated text one", 0.91);
    const b = makeHit("b", "docs/b.md", "Beta", "Unrelated text two", 0.82);

    const signals = extractQuerySignals("completely different semantic concept");
    expect(scoreLexicalCandidate(a, signals)).toBe(0);
    expect(scoreLexicalCandidate(b, signals)).toBe(0);

    const fused = fuseVectorAndLexicalRRF([b, a], "completely different semantic concept");
    expect(fused.map((r) => r.chunkId)).toEqual(["a", "b"]);
    expect(fused[0]?.similarity).toBe(0.91);
  });

  test("maps vector and lexical ranks deterministically with similarity tie-breaks", () => {
    const vectorSorted = makeHit("v1", "docs/a.md", "Alpha", "vector leader", 0.9);
    const vectorTie = makeHit("v2", "docs/b.md", "Beta", "same dense score", 0.8);
    const lexicalFirst = makeHit("l1", "src/rag/mastra-rag.ts", "mastra-rag.ts", "MLX_QUEUE_TIMEOUT", 0.7);
    const lexicalSecond = makeHit("l2", "src/rag/other.ts", "other.ts", "MLX_QUEUE_TIMEOUT", 0.6);

    const fused = fuseDualPathRRF(
      [vectorTie, vectorSorted],
      [lexicalSecond, lexicalFirst],
      "src/rag/mastra-rag.ts MLX_QUEUE_TIMEOUT",
      { minSimilarity: 0 },
    );
    expect(fused.length).toBe(4);
    const meta = (id: string) =>
      fused.find((item) => item.chunkId === id)?.metadata.hybrid as
        | { vectorRank: number | null; lexicalRank: number | null }
        | undefined;
    expect(meta("v1")?.vectorRank).toBe(1);
    expect(meta("v2")?.vectorRank).toBe(2);
    expect(meta("l1")?.lexicalRank).toBe(1);
    expect(meta("l2")?.lexicalRank).toBe(2);
  });
});
