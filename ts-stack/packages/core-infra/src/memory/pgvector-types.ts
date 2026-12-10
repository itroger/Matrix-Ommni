export type MemorySourceMode = "chat" | "code" | "system";
export type MemoryKind = "fact" | "preference" | "decision" | "code_context" | "summary";

export interface RagDocument {
  id: string;
  source: string;
  title: string;
  docType: string;
  contentHash: string;
  chunkCount: number;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface RagChunkInput {
  chunkIndex: number;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface RagSearchResult {
  chunkId: string;
  documentId: string;
  source: string;
  title: string;
  docType: string;
  chunkIndex: number;
  content: string;
  similarity: number;
  metadata: Record<string, unknown>;
}

export interface RagChunkWithEmbedding extends RagSearchResult {
  embedding: number[];
}

export interface RagStats {
  documentCount: number;
  chunkCount: number;
}

