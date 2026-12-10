export type MemorySourceMode = "chat" | "code" | "system";
export type MemoryKind = "fact" | "preference" | "decision" | "code_context" | "summary";

export interface MemoryEntry {
  id: string;
  sessionId: string | null;
  sourceMode: MemorySourceMode;
  kind: MemoryKind;
  content: string;
  importance: number;
  metadata: Record<string, unknown>;
  similarity?: number;
  createdAt: string;
}

export interface UpsertMemoryInput {
  sessionId?: string | null;
  sourceMode: MemorySourceMode;
  kind: MemoryKind;
  content: string;
  embedding?: number[] | null;
  importance?: number;
  metadata?: Record<string, unknown>;
}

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

export interface PersistedEvalAverages {
  relevancy: number;
  completeness: number;
  safety: number;
  faithfulness?: number;
  hallucination?: number;
  bias?: number;
  toxicity?: number;
  toneConsistency?: number;
  summarization?: number;
  overall: number;
}

export interface PersistedEvalRun {
  id: string;
  source: "chat" | "network" | "manual" | "batch";
  sessionId?: string;
  modelId?: string;
  inputPreview: string;
  outputPreview: string;
  scores: {
    relevancy: number;
    completeness: number;
    safety: number;
    faithfulness?: number;
    hallucination?: number;
    bias?: number;
    toxicity?: number;
    toneConsistency?: number;
    summarization?: number;
    overall: number;
  };
  details: Record<string, unknown>;
  createdAt: string;
}

export interface PersistedTelemetrySpan {
  traceId: string;
  spanId: string;
  name: string;
  status: "ok" | "error";
  startTime: string;
  durationMs: number;
  attributes: Record<string, string | number | boolean>;
  errorMessage?: string;
}
