import type { MastraVector, VectorFilter } from "@mastra/core/vector";
import { GraphRAG, type GraphRAGSnapshot } from "@mastra/rag";
import type { RagGraphStats } from "./rag-types.ts";

export interface GraphRankedNode {
  id: string;
  content: string;
  score: number;
  metadata?: Record<string, unknown>;
}

/**
 * Owns the in-memory `@mastra/rag` `GraphRAG` snapshot and its dirty/threshold
 * state, isolated from the RAG engine's query/ingestion orchestration.
 */
export class MatrixGraphRagIndex {
  private graphRag: GraphRAG | null = null;
  private graphDirty = true;
  private graphBuiltAt: string | null = null;

  constructor(
    public dimension: number,
    public threshold: number,
  ) {}

  invalidate(): void {
    this.graphDirty = true;
  }

  needsRebuild(requestedThreshold: number): boolean {
    return !this.graphRag || this.graphDirty || requestedThreshold !== this.threshold;
  }

  hasNodes(): boolean {
    return Boolean(this.graphRag && this.graphRag.getNodes().length > 0);
  }

  nodeCount(): number {
    return this.graphRag?.getNodes().length ?? 0;
  }

  async rebuild(args: {
    vectorStore: MastraVector<VectorFilter>;
    indexName: string;
    ensureVectorIndex: (dimension: number) => Promise<void>;
    threshold: number;
    maxNodes?: number;
    sourcePrefix?: string;
  }): Promise<RagGraphStats> {
    await args.ensureVectorIndex(this.dimension);
    // Metadata-only query (no query vector): fetches every indexed chunk
    // instead of relying on an approximate HNSW nearest-neighbour probe.
    const hits = await args.vectorStore.query({
      indexName: args.indexName,
      filter: { documentId: { $ne: null } },
      topK: args.maxNodes ?? 1500,
      includeVector: true,
    });

    const chunks = hits
      .filter((hit) => {
        if (!hit.vector?.length) return false;
        if (!args.sourcePrefix) return true;
        const src = String((hit.metadata as Record<string, unknown> | undefined)?.source ?? "");
        return src.startsWith(args.sourcePrefix);
      })
      .map((hit) => {
        const meta = (hit.metadata ?? {}) as Record<string, unknown>;
        return {
          chunkId: hit.id,
          documentId: String(meta.documentId ?? ""),
          source: String(meta.source ?? ""),
          title: String(meta.title ?? "Untitled"),
          docType: String(meta.docType ?? "text"),
          chunkIndex: Number(meta.chunkIndex ?? 0),
          content: String(meta.text ?? ""),
          metadata: meta,
          embedding: hit.vector!,
        };
      });

    const dimension = chunks[0]?.embedding.length || this.dimension;
    const graph = new GraphRAG(dimension, args.threshold);

    if (chunks.length > 0) {
      graph.createGraph(
        chunks.map((c) => ({
          text: c.content,
          metadata: {
            ...c.metadata,
            chunkId: c.chunkId,
            documentId: c.documentId,
            source: c.source,
            title: c.title,
            docType: c.docType,
            chunkIndex: c.chunkIndex,
          },
        })),
        chunks.map((c) => ({ vector: c.embedding })),
      );
    }

    this.graphRag = graph;
    this.dimension = dimension;
    this.threshold = args.threshold;
    this.graphDirty = false;
    this.graphBuiltAt = new Date().toISOString();
    return this.getStats();
  }

  getStats(): RagGraphStats {
    const nodes = this.graphRag?.getNodes().length ?? 0;
    // GraphRAG stores bidirectional edges as two directed entries per pair
    const rawEdges = this.graphRag?.getEdges().length ?? 0;
    return {
      nodeCount: nodes,
      edgeCount: Math.floor(rawEdges / 2),
      dimension: this.dimension,
      threshold: this.threshold,
      dirty: this.graphDirty,
      builtAt: this.graphBuiltAt,
    };
  }

  exportSnapshot(): GraphRAGSnapshot | null {
    return this.graphRag ? this.graphRag.serialize() : null;
  }

  importSnapshot(snapshot: GraphRAGSnapshot): RagGraphStats {
    this.graphRag = GraphRAG.deserialize(snapshot);
    this.dimension = snapshot.dimension;
    this.threshold = snapshot.threshold;
    this.graphDirty = false;
    this.graphBuiltAt = new Date().toISOString();
    return this.getStats();
  }

  rank(args: {
    queryVector: number[];
    topK: number;
    randomWalkSteps?: number;
    restartProb?: number;
    filter?: Record<string, unknown>;
  }): GraphRankedNode[] {
    if (!this.graphRag) return [];
    return this.graphRag.query({
      query: args.queryVector,
      topK: Math.min(args.topK, this.graphRag.getNodes().length),
      randomWalkSteps: args.randomWalkSteps ?? 100,
      restartProb: args.restartProb ?? 0.15,
      filter: args.filter,
    }) as GraphRankedNode[];
  }
}
