import type { Pool } from "pg";
import type { EmbeddingProvider } from "./embedding-provider.ts";
import { formatVectorLiteral, parseVectorLiteral } from "./pgvector-vector.ts";
import type {
  RagChunkInput,
  RagChunkWithEmbedding,
  RagDocument,
  RagSearchResult,
  RagStats,
} from "./pgvector-types.ts";

/** Maps a `rag_documents` row onto the public `RagDocument` shape. */
export function mapRagDocumentRow(row: Record<string, unknown>): RagDocument {
  return {
    id: String(row.id),
    source: String(row.source),
    title: String(row.title),
    docType: String(row.doc_type),
    contentHash: String(row.content_hash),
    chunkCount: Number(row.chunk_count ?? 0),
    metadata: (row.metadata as Record<string, unknown>) ?? {},
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

/**
 * Creates the RAG tables and their pgvector/HNSW indexes if missing. Callers
 * are expected to cache the result (idempotent DDL, safe to re-run).
 */
export async function ensureRagSchema(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rag_documents (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      source TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      doc_type TEXT NOT NULL DEFAULT 'text',
      content_hash TEXT NOT NULL,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rag_chunks (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      document_id UUID NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
      chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL,
      embedding vector(2304) NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_document_id ON rag_chunks (document_id);
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_rag_chunks_embedding_hnsw
      ON rag_chunks USING hnsw ((embedding::halfvec(2304)) halfvec_cosine_ops)
      WITH (m = 16, ef_construction = 64);
  `);
}

export async function getRagDocumentBySource(
  pool: Pool,
  source: string,
): Promise<RagDocument | null> {
  const { rows } = await pool.query(
    `SELECT * FROM rag_documents WHERE source = $1 LIMIT 1`,
    [source],
  );
  return rows[0] ? mapRagDocumentRow(rows[0]) : null;
}

export async function upsertRagDocument(
  pool: Pool,
  embedder: EmbeddingProvider,
  input: {
    source: string;
    title: string;
    docType: string;
    contentHash: string;
    metadata?: Record<string, unknown>;
    chunks: RagChunkInput[];
    /**
     * When true, vectors are managed externally by `@mastra/pg` `PgVector`
     * (`MatrixPgVector`); only the `rag_documents` catalog row is upserted
     * without re-embedding or writing to the legacy `rag_chunks` table.
     */
    skipChunkVectors?: boolean;
    chunkCount?: number;
  },
): Promise<RagDocument> {
  const skipVectors = Boolean(input.skipChunkVectors);
  const effectiveChunkCount = input.chunkCount ?? input.chunks.length;
  // Batch-embed all chunks before opening the DB transaction only when writing
  // legacy `rag_chunks` rows directly.
  const batch = skipVectors
    ? null
    : await embedder.embedBatch(
        input.chunks.map((c) => c.content),
        { input: "passage" },
      );
  const client = await pool.connect();
  let releaseErr: Error | undefined;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `INSERT INTO rag_documents (source, title, doc_type, content_hash, chunk_count, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)
       ON CONFLICT (source) DO UPDATE
         SET title = EXCLUDED.title,
             doc_type = EXCLUDED.doc_type,
             content_hash = EXCLUDED.content_hash,
             chunk_count = EXCLUDED.chunk_count,
             metadata = EXCLUDED.metadata,
             updated_at = NOW()
       RETURNING *`,
      [
        input.source,
        input.title,
        input.docType,
        input.contentHash,
        effectiveChunkCount,
        JSON.stringify({
          ...(input.metadata ?? {}),
          ...(batch
            ? {
                embeddingProvider: batch.provider,
                embeddingModel: batch.model,
              }
            : {}),
        }),
      ],
    );
    const doc = mapRagDocumentRow(rows[0]);

    if (!skipVectors && batch) {
      await client.query(`DELETE FROM rag_chunks WHERE document_id = $1`, [doc.id]);

      for (let i = 0; i < input.chunks.length; i++) {
        const chunk = input.chunks[i]!;
        const embeddingLiteral = formatVectorLiteral(batch.vectors[i]!);
        await client.query(
          `INSERT INTO rag_chunks (document_id, chunk_index, content, embedding, metadata)
           VALUES ($1, $2, $3, $4::vector, $5::jsonb)`,
          [
            doc.id,
            chunk.chunkIndex,
            chunk.content,
            embeddingLiteral,
            JSON.stringify(chunk.metadata ?? {}),
          ],
        );
      }
    }

    await client.query("COMMIT");
    return doc;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      releaseErr = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(releaseErr);
  }
}

/**
 * Re-embeds all existing `rag_chunks` using the active EmbeddingProvider
 * (e.g. upgrading from local feature-hash vectors to neural `mlx-community/embeddinggemma-2-8bit`).
 *
 * Safety guarantees:
 * - Refuses to run when a neural endpoint is configured but currently unreachable
 *   (provider in `local-fallback` mode). Overwriting neural vectors with
 *   feature-hash vectors would silently corrupt the entire index, since the two
 *   embeddings live in completely unrelated vector spaces.
 * - Embeds everything BEFORE writing and verifies no batch silently degraded to
 *   the local fallback mid-flight.
 * - Applies all row updates inside a single transaction, so a mid-reindex
 *   failure cannot leave the corpus half-migrated between vector spaces.
 */
export async function reindexAllEmbeddings(
  pool: Pool,
  embedder: EmbeddingProvider,
): Promise<{
  provider: string;
  model: string;
  ragChunksUpdated: number;
}> {
  const info = embedder.getInfo();

  if (info.endpoint) {
    // Probe the provider first: a transient :8081 timeout must abort the
    // reindex instead of overwriting the whole index with hash vectors.
    const probe = await embedder.embed("reindex probe", { input: "passage" });
    if (probe.provider === "local-fallback") {
      throw new Error(
        "Refusing to reindex: embedding endpoint is configured but currently unreachable " +
          "(provider fell back to local feature-hash vectors). Overwriting neural vectors " +
          "with hash vectors would corrupt the index. Retry once the embedding server is healthy.",
      );
    }
  }

  const { rows: chunkRows } = await pool.query<{ id: string; content: string }>(
    `SELECT id, content FROM rag_chunks ORDER BY created_at ASC`,
  );

  const chunkBatch = await embedder.embedBatch(
    chunkRows.map((r) => r.content),
    { input: "passage" },
  );

  if (info.endpoint && chunkBatch.provider === "local-fallback") {
    throw new Error(
      "Refusing to reindex: embedding degraded to local-fallback mid-flight; " +
        "no rows were written.",
    );
  }

  const client = await pool.connect();
  let releaseErr: Error | undefined;
  try {
    await client.query("BEGIN");
    for (let i = 0; i < chunkRows.length; i++) {
      await client.query(`UPDATE rag_chunks SET embedding = $2::vector WHERE id = $1`, [
        chunkRows[i]!.id,
        formatVectorLiteral(chunkBatch.vectors[i]!),
      ]);
    }
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      releaseErr = rollbackErr instanceof Error ? rollbackErr : new Error(String(rollbackErr));
    }
    throw err;
  } finally {
    client.release(releaseErr);
  }

  return {
    // Report the provider/model that actually produced the vectors, not the
    // possibly-stale live info.
    provider: chunkBatch.provider,
    model: chunkBatch.model,
    ragChunksUpdated: chunkRows.length,
  };
}

export async function searchRagChunks(
  pool: Pool,
  embedder: EmbeddingProvider,
  options: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
  },
): Promise<RagSearchResult[]> {
  const query = options.query.trim();
  if (!query) return [];

  const topK = Math.min(Math.max(options.topK ?? 6, 1), 30);
  const minSimilarity = options.minSimilarity ?? 0.08;
  // Retrieval query → E5 "query: " prefix (stored chunks use "passage: ").
  const { vector } = await embedder.embed(query, { input: "query" });
  const vectorLiteral = formatVectorLiteral(vector);

  // Extract up to 6 meaningful keywords for hybrid lexical boost alongside pgvector cosine similarity
  const keywords = Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[\s,，。！？、;；:：()（）[\]【】/\\]+/)
        .filter((token) => token.length >= 2),
    ),
  ).slice(0, 6);

  const params: unknown[] = [vectorLiteral];
  const conditions: string[] = [];

  if (options.sourcePrefix) {
    const escapedPrefix = options.sourcePrefix.replace(/[\\%_]/g, "\\$&");
    params.push(`${escapedPrefix}%`);
    conditions.push(`d.source LIKE $${params.length} ESCAPE '\\'`);
  }

  const candidateLimit = Math.max(topK * 4, 24);
  params.push(candidateLimit);

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const { rows } = await pool.query(
    `SELECT
       c.id AS chunk_id,
       c.document_id,
       d.source,
       d.title,
       d.doc_type,
       c.chunk_index,
       c.content,
       c.metadata,
       (1 - (c.embedding::halfvec(2304) <=> $1::halfvec(2304))) AS cosine_similarity
     FROM rag_chunks c
     JOIN rag_documents d ON d.id = c.document_id
     ${whereClause}
     ORDER BY c.embedding::halfvec(2304) <=> $1::halfvec(2304) ASC
     LIMIT $${params.length}`,
    params,
  );

  const scored = rows.map((row) => {
    const baseSim = Number(row.cosine_similarity ?? 0);
    const haystack = `${String(row.title)} ${String(row.source)} ${String(row.content)}`.toLowerCase();
    let lexicalHits = 0;
    for (const kw of keywords) {
      if (haystack.includes(kw)) lexicalHits += 1;
    }
    const lexicalBoost = keywords.length > 0 ? (lexicalHits / keywords.length) * 0.25 : 0;
    const finalScore = Math.min(1, baseSim + lexicalBoost);

    return {
      chunkId: String(row.chunk_id),
      documentId: String(row.document_id),
      source: String(row.source),
      title: String(row.title),
      docType: String(row.doc_type),
      chunkIndex: Number(row.chunk_index),
      content: String(row.content),
      similarity: Number(finalScore.toFixed(4)),
      metadata: (row.metadata as Record<string, unknown>) ?? {},
    } satisfies RagSearchResult;
  });

  return scored
    .filter((item) => item.similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, topK);
}

export async function listRagDocuments(pool: Pool, limit = 100): Promise<RagDocument[]> {
  const { rows } = await pool.query(
    `SELECT * FROM rag_documents ORDER BY updated_at DESC LIMIT $1`,
    [limit],
  );
  return rows.map((row) => mapRagDocumentRow(row));
}

export async function deleteRagDocument(pool: Pool, idOrSource: string): Promise<boolean> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSource);
  const { rowCount } = isUuid
    ? await pool.query(`DELETE FROM rag_documents WHERE id = $1`, [idOrSource])
    : await pool.query(`DELETE FROM rag_documents WHERE source = $1`, [idOrSource]);
  return (rowCount ?? 0) > 0;
}

export async function getRagStats(pool: Pool): Promise<RagStats> {
  const { rows } = await pool.query<{ doc_count: string; chunk_count: string }>(`
    SELECT
      (SELECT COUNT(*)::text FROM rag_documents) AS doc_count,
      (SELECT COUNT(*)::text FROM rag_chunks) AS chunk_count
  `);
  return {
    documentCount: Number(rows[0]?.doc_count ?? 0),
    chunkCount: Number(rows[0]?.chunk_count ?? 0),
  };
}

/**
 * Queries `rag_chunks` directly with a pre-computed dense query vector.
 * Used by `@mastra/rag`'s `createVectorQueryTool` / `createGraphRAGTool` via
 * the `MastraVector` adapter so vector queries share the exact same `rag_chunks`
 * halfvec(2304) HNSW index.
 */
export async function queryRagChunksByVector(
  pool: Pool,
  options: {
    queryVector: number[];
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
    filter?: Record<string, unknown>;
    includeVector?: boolean;
  },
): Promise<Array<RagSearchResult & { embedding?: number[] }>> {
  if (!options.queryVector.length) return [];
  const topK = Math.min(Math.max(options.topK ?? 10, 1), 100);
  const minSimilarity = options.minSimilarity ?? 0;
  const vectorLiteral = formatVectorLiteral(options.queryVector);

  const params: unknown[] = [vectorLiteral];
  const conditions: string[] = [];

  if (options.sourcePrefix) {
    const escapedPrefix = options.sourcePrefix.replace(/[\\%_]/g, "\\$&");
    params.push(`${escapedPrefix}%`);
    conditions.push(`d.source LIKE $${params.length} ESCAPE '\\'`);
  }

  if (options.filter && Object.keys(options.filter).length > 0) {
    const jsonFilter: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(options.filter)) {
      if (value === undefined) continue;
      if (key === "source" && typeof value === "string") {
        params.push(value);
        conditions.push(`d.source = $${params.length}`);
      } else if (key === "title" && typeof value === "string") {
        params.push(value);
        conditions.push(`d.title = $${params.length}`);
      } else if (key === "docType" && typeof value === "string") {
        params.push(value);
        conditions.push(`d.doc_type = $${params.length}`);
      } else if (key === "documentId" && typeof value === "string") {
        params.push(value);
        conditions.push(`c.document_id::text = $${params.length}`);
      } else if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        jsonFilter[key] = value;
      }
    }
    if (Object.keys(jsonFilter).length > 0) {
      params.push(JSON.stringify(jsonFilter));
      conditions.push(`c.metadata @> $${params.length}::jsonb`);
    }
  }

  params.push(topK);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const embeddingSelect = options.includeVector ? ", c.embedding::text AS embedding_text" : "";

  const { rows } = await pool.query(
    `SELECT
       c.id AS chunk_id,
       c.document_id,
       d.source,
       d.title,
       d.doc_type,
       c.chunk_index,
       c.content,
       c.metadata,
       (1 - (c.embedding::halfvec(2304) <=> $1::halfvec(2304))) AS cosine_similarity
       ${embeddingSelect}
     FROM rag_chunks c
     JOIN rag_documents d ON d.id = c.document_id
     ${whereClause}
     ORDER BY c.embedding::halfvec(2304) <=> $1::halfvec(2304) ASC
     LIMIT $${params.length}`,
    params,
  );

  return rows
    .map((row) => {
      const sim = Math.max(0, Math.min(1, Number(row.cosine_similarity ?? 0)));
      const item: RagSearchResult & { embedding?: number[] } = {
        chunkId: String(row.chunk_id),
        documentId: String(row.document_id),
        source: String(row.source),
        title: String(row.title),
        docType: String(row.doc_type),
        chunkIndex: Number(row.chunk_index),
        content: String(row.content),
        similarity: Number(sim.toFixed(4)),
        metadata: (row.metadata as Record<string, unknown>) ?? {},
      };
      if (options.includeVector && row.embedding_text != null) {
        item.embedding = parseVectorLiteral(row.embedding_text);
      }
      return item;
    })
    .filter((item) => item.similarity >= minSimilarity);
}

/**
 * Loads stored `rag_chunks` together with their dense embeddings so `@mastra/rag`'s
 * `GraphRAG` can construct a semantic similarity graph for random-walk traversal.
 */
export async function listRagChunksWithEmbeddings(
  pool: Pool,
  options?: { sourcePrefix?: string; limit?: number },
): Promise<RagChunkWithEmbedding[]> {
  const limit = Math.min(Math.max(options?.limit ?? 1500, 1), 5000);
  const params: unknown[] = [];
  const conditions: string[] = [];

  if (options?.sourcePrefix) {
    const escapedPrefix = options.sourcePrefix.replace(/[\\%_]/g, "\\$&");
    params.push(`${escapedPrefix}%`);
    conditions.push(`d.source LIKE $${params.length} ESCAPE '\\'`);
  }

  params.push(limit);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const { rows } = await pool.query(
    `SELECT
       c.id AS chunk_id,
       c.document_id,
       d.source,
       d.title,
       d.doc_type,
       c.chunk_index,
       c.content,
       c.metadata,
       c.embedding::text AS embedding_text
     FROM rag_chunks c
     JOIN rag_documents d ON d.id = c.document_id
     ${whereClause}
     ORDER BY d.updated_at DESC, c.chunk_index ASC
     LIMIT $${params.length}`,
    params,
  );

  return rows
    .map((row) => ({
      chunkId: String(row.chunk_id),
      documentId: String(row.document_id),
      source: String(row.source),
      title: String(row.title),
      docType: String(row.doc_type),
      chunkIndex: Number(row.chunk_index),
      content: String(row.content),
      similarity: 1,
      metadata: (row.metadata as Record<string, unknown>) ?? {},
      embedding: parseVectorLiteral(row.embedding_text),
    }))
    .filter((row) => row.embedding.length > 0);
}

export async function updateRagChunk(
  pool: Pool,
  chunkId: string,
  update: { vector?: number[]; metadata?: Record<string, unknown> },
): Promise<boolean> {
  const sets: string[] = [];
  const params: unknown[] = [];

  if (update.vector && update.vector.length > 0) {
    params.push(formatVectorLiteral(update.vector));
    sets.push(`embedding = $${params.length}::vector`);
  }
  if (update.metadata !== undefined) {
    params.push(JSON.stringify(update.metadata));
    sets.push(`metadata = $${params.length}::jsonb`);
    if (typeof update.metadata.text === "string" && update.metadata.text.trim()) {
      params.push(update.metadata.text);
      sets.push(`content = $${params.length}`);
    }
  }
  if (sets.length === 0) return false;

  params.push(chunkId);
  const res = await pool.query(
    `UPDATE rag_chunks SET ${sets.join(", ")} WHERE id = $${params.length}`,
    params,
  );
  return (res.rowCount ?? 0) > 0;
}

export async function deleteRagChunk(pool: Pool, chunkId: string): Promise<boolean> {
  const res = await pool.query(`DELETE FROM rag_chunks WHERE id = $1`, [chunkId]);
  return (res.rowCount ?? 0) > 0;
}

export async function clearRagCorpus(pool: Pool): Promise<void> {
  await pool.query(`DELETE FROM rag_chunks`);
  await pool.query(`DELETE FROM rag_documents`);
}
