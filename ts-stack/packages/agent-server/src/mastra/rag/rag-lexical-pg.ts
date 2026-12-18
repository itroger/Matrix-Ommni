import type { RagSearchResult } from "@matrix-agent/core-infra";
import {
  buildLexicalSearchTerms,
  extractQuerySignals,
  type HybridQuerySignals,
  scoreLexicalCandidate,
} from "./hybrid-retrieval.ts";

/**
 * Independent PostgreSQL lexical retrieval leg for Matrix hybrid RAG.
 *
 * Why this exists alongside `@mastra/rag` / `@mastra/pg` (AGENTS.md Rule 15):
 * Mastra's `PgVector.query()` only performs dense vector search, while RAG
 * needs a second, independent path for exact file paths, code identifiers,
 * error codes, and CJK terms that dense embeddings often miss. This module
 * reads only the `metadata` column that `@mastra/pg` already owns (no new
 * table, no duplicate chunk store) and never writes to the vector table.
 */

export interface PgLexicalQueryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface PgLexicalSearchArgs {
  pool: PgLexicalQueryable;
  indexName: string;
  query: string;
  topK: number;
  /** Optional `@mastra/pg`-style metadata equality filter (JSON string or object). */
  filter?: Record<string, unknown> | string;
  sourcePrefix?: string;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function parseFilter(
  filter: Record<string, unknown> | string | undefined,
): Record<string, unknown> {
  if (!filter) return {};
  if (typeof filter === "string") {
    try {
      const parsed = JSON.parse(filter) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return filter;
}

function buildSql(
  args: PgLexicalSearchArgs,
  terms: string[],
): {
  text: string;
  values: unknown[];
} {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(args.indexName)) {
    throw new Error(`Invalid RAG index name: ${args.indexName}`);
  }
  const table = `"${args.indexName}"`;
  const values: unknown[] = [];
  const add = (value: unknown) => {
    values.push(value);
    return `$${values.length}`;
  };

  const patterns = terms.map((term) => `%${escapeLike(term)}%`);
  const patternParam = add(patterns);
  const clauses = [
    `metadata->>'text' ILIKE ANY(${patternParam}::text[])`,
    `metadata->>'title' ILIKE ANY(${patternParam}::text[])`,
    `metadata->>'source' ILIKE ANY(${patternParam}::text[])`,
  ];

  const filter = parseFilter(args.filter);
  for (const [rawKey, expected] of Object.entries(filter)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(rawKey)) continue;
    if (expected === undefined) continue;
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      const ops = expected as Record<string, unknown>;
      if (typeof ops.$eq === "string" || typeof ops.$eq === "number") {
        clauses.push(`metadata->>${add(rawKey)} = ${add(String(ops.$eq))}`);
      } else if (typeof ops.$ne === "string" || typeof ops.$ne === "number") {
        clauses.push(`metadata->>${add(rawKey)} IS DISTINCT FROM ${add(String(ops.$ne))}`);
      } else if (typeof ops.$ne === "object" && ops.$ne === null) {
        clauses.push(`metadata->>${add(rawKey)} IS NOT NULL`);
      }
      continue;
    }
    if (
      typeof expected === "string" ||
      typeof expected === "number" ||
      typeof expected === "boolean"
    ) {
      clauses.push(`metadata->>${add(rawKey)} = ${add(String(expected))}`);
    }
  }
  if (args.sourcePrefix) {
    clauses.push(`metadata->>'source' LIKE ${add(`${escapeLike(args.sourcePrefix)}%`)}`);
  }

  const limit = Math.min(Math.max(args.topK * 4, args.topK), 200);
  const limitParam = add(limit);
  const text = `
    SELECT vector_id AS id, metadata
    FROM ${table}
    WHERE (${clauses.join(" OR ")})
      AND (namespace IS NULL OR namespace = 'default')
    LIMIT ${limitParam}`;
  return { text, values };
}

export async function searchPgVectorLexical(args: PgLexicalSearchArgs): Promise<RagSearchResult[]> {
  const signals: HybridQuerySignals = extractQuerySignals(args.query);
  const terms = buildLexicalSearchTerms(signals);
  if (terms.length === 0) return [];

  const { text, values } = buildSql(args, terms);
  const { rows } = await args.pool.query(text, values);

  return rows
    .map((row): RagSearchResult => {
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      const item: RagSearchResult = {
        chunkId: String(row.id),
        documentId: String(meta.documentId ?? ""),
        source: String(meta.source ?? ""),
        title: String(meta.title ?? ""),
        docType: String(meta.docType ?? "text"),
        chunkIndex: Number(meta.chunkIndex ?? 0),
        content: String(meta.text ?? ""),
        similarity: 0,
        metadata: meta,
      };
      const lexicalScore = scoreLexicalCandidate(item, signals);
      return {
        ...item,
        similarity: Number(lexicalScore.toFixed(4)),
        metadata: {
          ...meta,
          hybrid: {
            ...(typeof meta.hybrid === "object" && meta.hybrid !== null
              ? (meta.hybrid as Record<string, unknown>)
              : {}),
            lexicalScore,
          },
        },
      };
    })
    .filter((item) => {
      if (item.similarity <= 0) return false;
      if (args.sourcePrefix && !item.source.startsWith(args.sourcePrefix)) return false;
      return true;
    })
    .sort((a, b) => b.similarity - a.similarity || a.chunkId.localeCompare(b.chunkId))
    .slice(0, Math.min(Math.max(args.topK, 1), 200));
}
