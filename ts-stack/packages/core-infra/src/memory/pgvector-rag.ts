import { count, desc, eq, sql } from "drizzle-orm";
import type { MatrixDb } from "../db/client.ts";
import { type RagDocumentRow, ragDocuments } from "../db/schema.ts";
import type { RagDocument, RagStats } from "./pgvector-types.ts";

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Maps a `rag_documents` Drizzle row onto the public `RagDocument` shape. */
export function mapRagDocumentRow(row: RagDocumentRow): RagDocument {
  return {
    id: row.id,
    source: row.source,
    title: row.title,
    docType: row.docType,
    contentHash: row.contentHash,
    chunkCount: Number(row.chunkCount ?? 0),
    metadata: row.metadata ?? {},
    createdAt: toIsoString(row.createdAt),
    updatedAt: toIsoString(row.updatedAt),
  };
}

export async function getRagDocumentBySource(
  db: MatrixDb,
  source: string,
): Promise<RagDocument | null> {
  const [row] = await db
    .select()
    .from(ragDocuments)
    .where(eq(ragDocuments.source, source))
    .limit(1);
  return row ? mapRagDocumentRow(row) : null;
}

export async function upsertRagDocument(
  db: MatrixDb,
  input: {
    source: string;
    title: string;
    docType: string;
    contentHash: string;
    chunkCount: number;
    metadata?: Record<string, unknown>;
  },
): Promise<RagDocument> {
  const [row] = await db
    .insert(ragDocuments)
    .values({
      source: input.source,
      title: input.title,
      docType: input.docType,
      contentHash: input.contentHash,
      chunkCount: input.chunkCount,
      metadata: input.metadata ?? {},
    })
    .onConflictDoUpdate({
      target: ragDocuments.source,
      set: {
        title: sql`excluded.title`,
        docType: sql`excluded.doc_type`,
        contentHash: sql`excluded.content_hash`,
        chunkCount: sql`excluded.chunk_count`,
        metadata: sql`excluded.metadata`,
        updatedAt: sql`NOW()`,
      },
    })
    .returning();
  return mapRagDocumentRow(row!);
}

export async function listRagDocuments(db: MatrixDb, limit = 100): Promise<RagDocument[]> {
  const rows = await db
    .select()
    .from(ragDocuments)
    .orderBy(desc(ragDocuments.updatedAt))
    .limit(limit);
  return rows.map((row) => mapRagDocumentRow(row));
}

export async function deleteRagDocument(db: MatrixDb, idOrSource: string): Promise<boolean> {
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSource);
  const deleted = await db
    .delete(ragDocuments)
    .where(isUuid ? eq(ragDocuments.id, idOrSource) : eq(ragDocuments.source, idOrSource))
    .returning({ id: ragDocuments.id });
  return deleted.length > 0;
}

export async function getRagStats(db: MatrixDb): Promise<RagStats> {
  const [row] = await db
    .select({
      docCount: count(),
      chunkCount: sql<number>`COALESCE(SUM(${ragDocuments.chunkCount}), 0)::int`,
    })
    .from(ragDocuments);
  return {
    documentCount: Number(row?.docCount ?? 0),
    chunkCount: Number(row?.chunkCount ?? 0),
  };
}
