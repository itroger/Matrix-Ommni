import type { RagSearchResult } from "@matrix-agent/core-infra";

/**
 * Lightweight bilingual (CJK + Latin) and code-aware hybrid retrieval helpers
 * for Matrix-AI's local knowledge base.
 *
 * Why this exists alongside `@mastra/rag` (AGENTS.md Rule 15):
 * `@mastra/rag@2.8.3` provides semantic vector search (`MastraVector`),
 * `GraphRAG`, and LLM-based `rerank()`, but has no built-in lexical / code-symbol
 * / file-path / CJK hybrid fusion (RRF). Code identifiers (`MatrixPgVector`,
 * `enqueueDurable`), file paths (`src/rag/mastra-rag.ts`), error codes
 * (`MLX_QUEUE_TIMEOUT`), and mixed Chinese/English queries frequently miss
 * exact matches in dense vector space alone.
 */

const PATH_OR_API_RE = /(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./:-]+|\/api\/[A-Za-z0-9_./:-]+)/g;
const IDENTIFIER_RE = /\b[A-Za-z_][A-Za-z0-9_.-]{2,}\b/g;
const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;

export interface HybridQuerySignals {
  rawLower: string;
  exactPaths: string[];
  exactIdentifiers: string[];
  terms: string[];
}

function splitIdentifierParts(token: string): string[] {
  // Split camelCase / PascalCase / snake_case / kebab-case / dot.case
  return token
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length >= 2);
}

function extractCjkNgrams(text: string): string[] {
  const tokens: string[] = [];
  const runs = text.match(CJK_RUN_RE) ?? [];
  for (const run of runs) {
    if (run.length === 1) {
      tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i++) {
      tokens.push(run.slice(i, i + 2));
    }
    if (run.length <= 4) {
      tokens.push(run);
    }
  }
  return tokens;
}

export function extractQuerySignals(query: string): HybridQuerySignals {
  const trimmed = query.trim();
  const rawLower = trimmed.toLowerCase();

  const exactPaths = Array.from(
    new Set((trimmed.match(PATH_OR_API_RE) ?? []).map((p) => p.toLowerCase())),
  );

  const rawIdentifiers = trimmed.match(IDENTIFIER_RE) ?? [];
  const exactIdentifiers = Array.from(
    new Set(
      rawIdentifiers.filter(
        (tok) =>
          /[A-Z]/.test(tok) ||
          tok.includes("_") ||
          tok.includes(".") ||
          tok.includes("-") ||
          /^[A-Z0-9_]{3,}$/.test(tok),
      ),
    ),
  );

  const termSet = new Set<string>();
  for (const path of exactPaths) {
    termSet.add(path);
    for (const seg of path.split("/").filter((s) => s.length >= 2)) {
      termSet.add(seg);
    }
  }
  for (const id of rawIdentifiers) {
    termSet.add(id.toLowerCase());
    for (const sub of splitIdentifierParts(id)) {
      termSet.add(sub);
    }
  }
  for (const cjk of extractCjkNgrams(trimmed)) {
    termSet.add(cjk);
  }

  return {
    rawLower,
    exactPaths,
    exactIdentifiers,
    terms: Array.from(termSet),
  };
}

/**
 * Computes a deterministic lexical + code-symbol + file-path relevance score
 * in `[0, 1]` for a candidate RAG chunk.
 */
export function scoreLexicalCandidate(
  candidate: RagSearchResult,
  signals: HybridQuerySignals,
): number {
  if (signals.terms.length === 0 && signals.exactPaths.length === 0) return 0;

  const sourceLower = candidate.source.toLowerCase();
  const titleLower = candidate.title.toLowerCase();
  const contentRaw = candidate.content;
  const contentLower = contentRaw.toLowerCase();
  const haystackLower = `${sourceLower}\n${titleLower}\n${contentLower}`;

  let score = 0;

  // 1. Exact file path / API route match (highest precision signal)
  if (signals.exactPaths.length > 0) {
    let pathHits = 0;
    for (const path of signals.exactPaths) {
      if (sourceLower.includes(path)) {
        pathHits += 1.0;
      } else if (haystackLower.includes(path)) {
        pathHits += 0.85;
      }
    }
    score += 0.45 * Math.min(1, pathHits / signals.exactPaths.length);
  }

  // 2. Exact code identifier / error code match (case-sensitive preferred)
  if (signals.exactIdentifiers.length > 0) {
    let idHits = 0;
    for (const id of signals.exactIdentifiers) {
      if (
        contentRaw.includes(id) ||
        candidate.source.includes(id) ||
        candidate.title.includes(id)
      ) {
        idHits += 1.0;
      } else if (haystackLower.includes(id.toLowerCase())) {
        idHits += 0.75;
      }
    }
    score += 0.35 * Math.min(1, idHits / signals.exactIdentifiers.length);
  }

  // 3. General bilingual + sub-identifier term coverage (BM25-like saturation)
  if (signals.terms.length > 0) {
    let matchedTerms = 0;
    let titleOrSourceBoost = 0;
    for (const term of signals.terms) {
      if (contentLower.includes(term)) {
        matchedTerms += 1;
      } else if (sourceLower.includes(term) || titleLower.includes(term)) {
        matchedTerms += 1;
        titleOrSourceBoost += 0.25;
      }
    }
    const coverage = matchedTerms / signals.terms.length;
    const bonus = Math.min(0.15, titleOrSourceBoost / signals.terms.length);
    score += 0.35 * coverage + bonus;
  }

  // 4. Exact phrase match bonus for short targeted queries
  if (signals.rawLower.length >= 4 && haystackLower.includes(signals.rawLower)) {
    score += 0.15;
  }

  return Number(Math.min(1, score).toFixed(4));
}

export interface HybridFusionOptions {
  /** Reciprocal Rank Fusion smoothing constant (standard default: 60). */
  rrfK?: number;
  /** Weight for vector rank in RRF (default: 0.55). */
  vectorWeight?: number;
  /** Weight for lexical/code/path rank in RRF (default: 0.45). */
  lexicalWeight?: number;
  /** Minimum similarity threshold after fusion (optional). */
  minSimilarity?: number;
}

/**
 * Deduplicates near-identical chunks (same document + normalized content prefix)
 * and fuses dense vector ranking with lexical/code/path ranking via Reciprocal
 * Rank Fusion (RRF).
 */
export function fuseVectorAndLexicalRRF(
  candidates: RagSearchResult[],
  query: string,
  options?: HybridFusionOptions,
): RagSearchResult[] {
  if (candidates.length === 0) return [];

  // Deduplicate exact/near-duplicate chunks by chunkId or (documentId + normalized text)
  const seenIds = new Set<string>();
  const seenContent = new Set<string>();
  const unique: RagSearchResult[] = [];
  for (const item of candidates) {
    if (seenIds.has(item.chunkId)) continue;
    const contentKey = `${item.documentId}::${item.content.trim().slice(0, 240)}`;
    if (seenContent.has(contentKey)) continue;
    seenIds.add(item.chunkId);
    seenContent.add(contentKey);
    unique.push(item);
  }

  const signals = extractQuerySignals(query);
  const k = options?.rrfK ?? 60;
  const vectorWeight = options?.vectorWeight ?? 0.55;
  const lexicalWeight = options?.lexicalWeight ?? 0.45;

  // Vector ranking (descending by dense vector similarity)
  const byVector = [...unique].sort((a, b) => b.similarity - a.similarity);
  const vectorRank = new Map<string, number>();
  byVector.forEach((item, idx) => vectorRank.set(item.chunkId, idx + 1));

  // Lexical + code + path ranking
  const lexicalScores = new Map<string, number>();
  for (const item of unique) {
    lexicalScores.set(item.chunkId, scoreLexicalCandidate(item, signals));
  }
  const byLexical = [...unique].sort((a, b) => {
    const diff = (lexicalScores.get(b.chunkId) ?? 0) - (lexicalScores.get(a.chunkId) ?? 0);
    if (diff !== 0) return diff;
    return b.similarity - a.similarity;
  });
  const lexicalRank = new Map<string, number>();
  byLexical.forEach((item, idx) => lexicalRank.set(item.chunkId, idx + 1));

  // Compute RRF scores and normalize onto [0, 1] relative to theoretical max RRF
  const maxRrf = (vectorWeight + lexicalWeight) / (k + 1);

  const fused = unique.map((item): RagSearchResult => {
    const vRank = vectorRank.get(item.chunkId) ?? unique.length;
    const lRank = lexicalRank.get(item.chunkId) ?? unique.length;
    const lexScore = lexicalScores.get(item.chunkId) ?? 0;

    // Only apply lexical rank contribution when there is a real lexical signal,
    // otherwise preserve pure vector ranking.
    const rawRrf =
      lexScore > 0
        ? vectorWeight / (k + vRank) + lexicalWeight / (k + lRank)
        : vectorWeight / (k + vRank);

    // Blend normalized RRF with direct lexical/vector strength so scores stay
    // meaningful against minSimilarity thresholds.
    const normalizedRrf = Math.min(1, rawRrf / maxRrf);
    const combinedScore =
      lexScore > 0
        ? Math.min(1, 0.5 * normalizedRrf + 0.3 * item.similarity + 0.2 * lexScore)
        : item.similarity;

    return {
      ...item,
      similarity: Number(combinedScore.toFixed(4)),
      metadata: {
        ...item.metadata,
        hybrid: {
          vectorSimilarity: Number(item.similarity.toFixed(4)),
          lexicalScore: lexScore,
          vectorRank: vRank,
          lexicalRank: lRank,
          rrfScore: Number(rawRrf.toFixed(6)),
        },
      },
    };
  });

  fused.sort((a, b) => b.similarity - a.similarity);

  const minSim = options?.minSimilarity ?? 0;
  return fused.filter((item) => item.similarity >= minSim);
}
