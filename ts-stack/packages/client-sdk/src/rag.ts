import type {
  DeleteRagDocumentResponse,
  RagDocumentsResponse,
  RagIngestPathRequest,
  RagIngestPathResult,
  RagIngestTextRequest,
  RagIngestTextResult,
  RagQueryRequest,
  RagQueryResponse,
} from "@matrix-agent/shared-types";
import { MATRIX_API, type OmniHttpContext, requestJson } from "./http.ts";

export async function listRagDocuments(
  ctx: OmniHttpContext,
  limit = 100,
  signal?: AbortSignal,
): Promise<RagDocumentsResponse> {
  return requestJson(ctx, "listRagDocuments", `${MATRIX_API}/rag/documents?limit=${limit}`, {
    signal,
  });
}

export async function ingestRagPath(
  ctx: OmniHttpContext,
  input: RagIngestPathRequest,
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
  input: RagIngestTextRequest,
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
  input: RagQueryRequest,
  signal?: AbortSignal,
): Promise<RagQueryResponse> {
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
): Promise<DeleteRagDocumentResponse> {
  return requestJson(
    ctx,
    "deleteRagDocument",
    `${MATRIX_API}/rag/documents/${encodeURIComponent(id)}`,
    { method: "DELETE", includeErrorBody: true, signal },
  );
}
