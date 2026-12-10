import type { Pool } from "pg";
import type { RagDocument, RagStats } from "./pgvector-types.ts";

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
 * Creates the `rag_documents` catalog table if missing. Chunk vectors live in
 * `@mastra/pg` `PgVector` (`MatrixPgVector`), not in a custom `rag_chunks` table.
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
  input: {
    source: string;
    title: string;
    docType: string;
    contentHash: string;
    chunkCount: number;
    metadata?: Record<string, unknown>;
  },
): Promise<RagDocument> {
  const { rows } = await pool.query(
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
      input.chunkCount,
      JSON.stringify(input.metadata ?? {}),
    ],
  );
  return mapRagDocumentRow(rows[0]);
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
      COUNT(*)::text AS doc_count,
      COALESCE(SUM(chunk_count), 0)::text AS chunk_count
    FROM rag_documents
  `);
  return {
    documentCount: Number(rows[0]?.doc_count ?? 0),
    chunkCount: Number(rows[0]?.chunk_count ?? 0),
  };
}
