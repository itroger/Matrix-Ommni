import { createHash } from "node:crypto";
import type { MastraLanguageModel } from "@mastra/core/agent";
import type { MastraEmbeddingModel, MastraVector, VectorFilter } from "@mastra/core/vector";
import type { EmbeddingProvider, MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { ModelTier } from "@matrix-agent/shared-types";
import { chunkRagDocument, normalizeExtractConfig } from "./rag-chunking.ts";
import { embedRagPassages } from "./rag-embeddings.ts";
import type { IngestTextInput, IngestTextResult, RagDocType } from "./rag-types.ts";

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function buildChunkVectorPayload(args: {
  documentId: string;
  ingestVersion: string;
  rawChunks: Array<{ text: string; metadata: Record<string, unknown> }>;
  title: string;
  source: string;
  docType: RagDocType;
  embedded: {
    vectors: number[][];
    provider: string;
    model: string;
    vectorSpace: string;
  };
  dimension: number;
}): {
  ids: string[];
  vectors: number[][];
  metadata: Array<Record<string, unknown>>;
} {
  const { documentId, ingestVersion, rawChunks, title, source, docType, embedded, dimension } =
    args;
  return {
    ids: rawChunks.map((_, idx) => `${documentId}:v:${ingestVersion}:chunk:${idx}`),
    vectors: embedded.vectors,
    metadata: rawChunks.map((chunk, idx) => ({
      ...chunk.metadata,
      // `@mastra/rag`'s rerank(), createVectorQueryTool(), and createGraphRAGTool() read `metadata.text`
      text: chunk.text,
      title,
      source,
      docType,
      chunkIndex: idx,
      documentId,
      ingestVersion,
      embeddingProvider: embedded.provider,
      embeddingModel: embedded.model,
      embeddingDimensions: dimension,
      vectorSpace: embedded.vectorSpace,
    })),
  };
}

export interface RagIngestContext {
  store: MatrixPostgresStore;
  embedder?: EmbeddingProvider;
  mastraEmbedder?: MastraEmbeddingModel<string>;
  vectorStore: MastraVector<VectorFilter>;
  extractModelOverride?: MastraLanguageModel;
  getIndexName(): string;
  getVectorSpaceKey(): string;
  getDimension(): number;
  setDimension(dimension: number): void;
  ensureVectorIndex(dimension?: number): Promise<void>;
  resolveLanguageModel(
    override: MastraLanguageModel | undefined,
    preferredTier?: ModelTier,
  ): Promise<MastraLanguageModel | null>;
  invalidateGraph(): void;
}

/** Ingests one document into the Matrix catalog + `@mastra/rag` vector index. */
export async function ingestRagText(
  ctx: RagIngestContext,
  input: IngestTextInput,
): Promise<IngestTextResult> {
  const docType: RagDocType = input.docType ?? "markdown";
  const source = input.source?.trim() || `manual://${input.title.trim()}`;
  const contentHash = sha256(input.content);
  const extractRequested = normalizeExtractConfig(input.extract) !== null;

  const existing = await ctx.store.getRagDocumentBySource(source);
  const activeSpace = ctx.getVectorSpaceKey();
  const existingEmbeddingMeta =
    existing?.metadata &&
    typeof existing.metadata.embedding === "object" &&
    existing.metadata.embedding !== null
      ? (existing.metadata.embedding as Record<string, unknown>)
      : undefined;
  const sameVectorSpace =
    !existingEmbeddingMeta?.vectorSpace || existingEmbeddingMeta.vectorSpace === activeSpace;
  const alreadyExtracted = Boolean(
    existing?.metadata &&
      typeof existing.metadata.extractedMetadata === "object" &&
      existing.metadata.extractedMetadata !== null &&
      (existing.metadata.extractedMetadata as Record<string, unknown>).enabled === true,
  );

  if (
    !input.force &&
    existing &&
    existing.contentHash === contentHash &&
    existing.chunkCount > 0 &&
    sameVectorSpace &&
    (!extractRequested || alreadyExtracted)
  ) {
    return {
      document: existing,
      skipped: true,
      chunkCount: existing.chunkCount,
    };
  }

  const baseMeta: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    title: input.title,
    source,
    docType,
  };

  const { chunks: rawChunks, extractedFields } = await chunkRagDocument({
    content: input.content,
    docType,
    metadata: baseMeta,
    chunkSize: input.chunkSize,
    overlap: input.overlap,
    extract: input.extract,
    extractModelOverride: ctx.extractModelOverride,
    resolveLanguageModel: ctx.resolveLanguageModel,
  });

  let extractedMetadataSummary: IngestTextResult["extractedMetadata"];
  if (extractedFields.length > 0) {
    let documentTitle: string | undefined;
    let chunksWithSummary = 0;
    let chunksWithKeywords = 0;
    let chunksWithQuestions = 0;

    for (const chunk of rawChunks) {
      const meta = chunk.metadata;
      if (!documentTitle && typeof meta.documentTitle === "string" && meta.documentTitle.trim()) {
        documentTitle = meta.documentTitle.trim();
      }
      if (typeof meta.sectionSummary === "string" && meta.sectionSummary.trim()) {
        chunksWithSummary += 1;
      }
      if (typeof meta.excerptKeywords === "string" && meta.excerptKeywords.trim()) {
        chunksWithKeywords += 1;
      }
      if (
        typeof meta.questionsThisExcerptCanAnswer === "string" &&
        meta.questionsThisExcerptCanAnswer.trim()
      ) {
        chunksWithQuestions += 1;
      }
    }

    extractedMetadataSummary = {
      enabled: true,
      fields: extractedFields,
      ...(documentTitle ? { documentTitle } : {}),
      chunksWithSummary,
      chunksWithKeywords,
      chunksWithQuestions,
    };
    baseMeta.extractedMetadata = extractedMetadataSummary;
  }

  // Compute embeddings BEFORE mutating rag_documents or deleting old vectors
  // so an embedding failure leaves existing data intact and retries unblocked.
  const embedded = await embedRagPassages(
    {
      embedder: ctx.embedder,
      mastraEmbedder: ctx.mastraEmbedder,
      dimension: ctx.getDimension(),
    },
    rawChunks.map((c) => c.text),
  );
  const dim = embedded.dimensions || ctx.getDimension();
  ctx.setDimension(dim);
  const indexName = ctx.getIndexName();
  await ctx.ensureVectorIndex(dim);

  const ingestVersion = crypto.randomUUID();
  const embeddingMeta = {
    provider: embedded.provider,
    model: embedded.model,
    dimensions: dim,
    vectorSpace: embedded.vectorSpace,
    indexName,
    ingestVersion,
  };
  baseMeta.embedding = embeddingMeta;

  let document: IngestTextResult["document"];

  if (existing?.id) {
    // Versioned update: stage new vectors while old vectors remain live,
    // update catalog metadata, then delete ONLY superseded vector versions.
    const staged = buildChunkVectorPayload({
      documentId: existing.id,
      ingestVersion,
      rawChunks,
      title: input.title,
      source,
      docType,
      embedded,
      dimension: dim,
    });
    const stagedIds = staged.ids;
    if (rawChunks.length > 0) {
      await ctx.vectorStore.upsert({
        indexName,
        ...staged,
      });
    }

    try {
      document = await ctx.store.upsertRagDocument({
        source,
        title: input.title,
        docType,
        contentHash,
        metadata: baseMeta,
        chunkCount: rawChunks.length,
      });
    } catch (err) {
      if (stagedIds.length > 0) {
        await ctx.vectorStore.deleteVectors({ indexName, ids: stagedIds }).catch((cleanupErr) => {
          console.warn(
            `[Matrix RAG] Failed to roll back staged vectors after catalog error: ${
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            }`,
          );
        });
      }
      throw err;
    }

    await ctx.vectorStore.deleteVectors({
      indexName,
      filter: { documentId: existing.id, ingestVersion: { $ne: ingestVersion } },
    });
  } else {
    // New document: create catalog entry to obtain UUID, upsert vectors,
    // and roll back the catalog entry if vector upsert fails so retries
    // are never blocked by contentHash deduplication.
    document = await ctx.store.upsertRagDocument({
      source,
      title: input.title,
      docType,
      contentHash,
      metadata: baseMeta,
      chunkCount: rawChunks.length,
    });

    if (rawChunks.length > 0) {
      try {
        const payload = buildChunkVectorPayload({
          documentId: document.id,
          ingestVersion,
          rawChunks,
          title: input.title,
          source,
          docType,
          embedded,
          dimension: dim,
        });
        await ctx.vectorStore.upsert({
          indexName,
          ...payload,
        });
      } catch (err) {
        await ctx.store.deleteRagDocument(document.id).catch((cleanupErr) => {
          console.warn(
            `[Matrix RAG] Failed to roll back catalog row after vector upsert error: ${
              cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            }`,
          );
        });
        throw err;
      }
    }
  }

  ctx.invalidateGraph();

  return {
    document,
    skipped: false,
    chunkCount: rawChunks.length,
    ...(extractedMetadataSummary ? { extractedMetadata: extractedMetadataSummary } : {}),
  };
}
