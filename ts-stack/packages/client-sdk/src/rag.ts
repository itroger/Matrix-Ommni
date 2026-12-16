import type {
  ModelTier,
  RagDocumentSummary,
  RagIngestPathResult,
  RagIngestTextResult,
  RagSearchHit,
  RagStats,
} from "@matrix-agent/shared-types";
import { MATRIX_API, requestJson, type OmniHttpContext } from "./http.ts";

export interface RagExtractRequestOptions {
  title?: boolean;
  summary?: boolean;
  keywords?: boolean;
  questions?: boolean;
  keywordsCount?: number;
  questionsCount?: number;
  modelTier?: ModelTier;
}

export async function listRagDocuments(
  ctx: OmniHttpContext,
  limit = 100,
  signal?: AbortSignal,
): Promise<{ stats: RagStats; documents: RagDocumentSummary[] }> {
  return requestJson(
    ctx,
    "listRagDocuments",
    `${MATRIX_API}/rag/documents?limit=${limit}`,
    { signal },
  );
}

export async function ingestRagPath(
  ctx: OmniHttpContext,
  input: {
    path: string;
    recursive?: boolean;
    maxFiles?: number;
    extract?: RagExtractRequestOptions;
    force?: boolean;
  },
  signal?: AbortSignal,
): Promise<RagIngestPathResult> {
  return requestJson(ctx, "ingestRagPath", `${MATRIX_API}/rag/ingest`, {
    method: "POST",
    body: input,
    includeErrorBody: true,
    signal,
  });
}

export async function ingestRagText(
  ctx: OmniHttpContext,
  input: {
    title: string;
    content: string;
    source?: string;
    docType?: "markdown" | "text" | "json" | "html";
    extract?: RagExtractRequestOptions;
    force?: boolean;
  },
  signal?: AbortSignal,
): Promise<RagIngestTextResult> {
  return requestJson(ctx, "ingestRagText", `${MATRIX_API}/rag/ingest`, {
    method: "POST",
    body: input,
    includeErrorBody: true,
    signal,
  });
}

export async function queryRag(
  ctx: OmniHttpContext,
  input: {
    query: string;
    topK?: number;
    minSimilarity?: number;
    sourcePrefix?: string;
    mode?: "hybrid" | "graph";
    rerank?: boolean;
    rerankWeights?: { semantic?: number; vector?: number; position?: number };
    randomWalkSteps?: number;
    restartProb?: number;
    graphThreshold?: number;
    modelTier?: ModelTier;
  },
  signal?: AbortSignal,
): Promise<{
  query: string;
  mode?: "hybrid" | "graph";
  reranked?: boolean;
  count: number;
  results: RagSearchHit[];
}> {
  return requestJson(ctx, "queryRag", `${MATRIX_API}/rag/query`, {
    method: "POST",
    body: input,
    includeErrorBody: true,
    signal,
  });
}

export async function deleteRagDocument(
  ctx: OmniHttpContext,
  id: string,
  signal?: AbortSignal,
): Promise<{ deleted: boolean; id: string }> {
  return requestJson(
    ctx,
    "deleteRagDocument",
    `${MATRIX_API}/rag/documents/${encodeURIComponent(id)}`,
    { method: "DELETE", includeErrorBody: true, signal },
  );
}
