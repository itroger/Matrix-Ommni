import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { embedMany, type EmbeddingModel } from "ai";
import type { CoreConfig } from "../config.ts";
import { computeLocalEmbedding, EMBEDDING_DIM } from "./local-embedder.ts";

export interface EmbeddingInfo {
  mode: "neural" | "local-fallback";
  provider: string;
  model: string;
  dimensions: number;
  endpoint: string | null;
}

/**
 * E5-family models (e.g. `multilingual-e5-small`) are trained with an
 * instruction prefix and require `"query: "` for retrieval queries and
 * `"passage: "` for stored documents/memories. Mixing prefixed and
 * unprefixed inputs silently degrades retrieval quality.
 */
export type EmbeddingInputKind = "query" | "passage";

export interface EmbeddingOptions {
  /** Defaults to `"passage"` (storage). Retrieval callers must pass `"query"`. */
  input?: EmbeddingInputKind;
}

export interface EmbeddingResult {
  vector: number[];
  provider: string;
  model: string;
}

export interface BatchEmbeddingResult {
  vectors: number[][];
  provider: string;
  model: string;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

function normalizeL2(vec: number[]): number[] {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i] ?? 0;
    normSq += v * v;
  }
  if (normSq === 0) return vec;
  const inv = 1 / Math.sqrt(normSq);
  return vec.map((v) => Number((v * inv).toFixed(6)));
}

function fitDimensions(vec: number[], targetDim = EMBEDDING_DIM): number[] {
  if (vec.length === targetDim) return normalizeL2(vec);
  if (vec.length > targetDim) return normalizeL2(vec.slice(0, targetDim));
  const padded = new Array<number>(targetDim).fill(0);
  for (let i = 0; i < vec.length; i++) {
    padded[i] = vec[i] ?? 0;
  }
  return normalizeL2(padded);
}

/**
 * Dual-mode Embedding Provider:
 * 1. Uses a real neural OpenAI-compatible `/embeddings` endpoint through
 *    `createOpenAICompatible(...).textEmbeddingModel()` + AI SDK `embedMany`
 *    (which owns batching and request serialization).
 * 2. Falls back to the zero-dependency 2304-dim `computeLocalEmbedding` hash
 *    embedder when no endpoint is configured or a request fails.
 *
 * The default endpoint is the bundled `infra/mlx-embeddings/server.py` on
 * `:8081`, serving `mlx-community/embeddinggemma-2-8bit` (native 2304 dims).
 * mlx-embeddings applies EmbeddingGemma's task prompts server-side; DeepSeek
 * itself has no embeddings API, so none of the chat traffic is reused for
 * embeddings.
 */
export class EmbeddingProvider {
  private readonly endpoint: string | null;
  private readonly model: string;
  private readonly providerName: string;
  private readonly dimensions: number;
  private readonly timeoutMs: number;
  private readonly remoteModel: EmbeddingModel<string> | null;
  private readonly usesE5Prefix: boolean;

  constructor(config?: Partial<CoreConfig>) {
    this.dimensions = config?.EMBEDDING_DIMENSIONS ?? EMBEDDING_DIM;
    this.timeoutMs = config?.EMBEDDING_TIMEOUT_MS ?? DEFAULT_REQUEST_TIMEOUT_MS;

    const customBase = config?.EMBEDDING_BASE_URL?.trim();
    const customKey = config?.EMBEDDING_API_KEY?.trim();
    const hasCustomEndpoint = Boolean(customBase) && Boolean(customKey);

    if (hasCustomEndpoint && customBase) {
      const baseURL = customBase.replace(/\/+$/, "");
      const modelId = config?.EMBEDDING_MODEL?.trim() || "text-embedding-3-small";
      this.endpoint = `${baseURL}/embeddings`;
      this.model = modelId;
      this.providerName = "custom-embeddings";
      this.remoteModel = createOpenAICompatible({
        name: "matrix-embeddings",
        baseURL,
        apiKey: customKey,
      }).textEmbeddingModel(modelId);
    } else {
      this.endpoint = null;
      this.model = "local-feature-hash-2304";
      this.providerName = "local-fallback";
      this.remoteModel = null;
    }
    // E5 models need "query: " / "passage: " prefixes (see EmbeddingInputKind).
    this.usesE5Prefix = /(^|[^a-z0-9])e5([^a-z0-9]|$)/i.test(this.model);
  }

  /**
   * Prepends the E5 instruction prefix when the active model requires it.
   * Idempotent: texts that already carry a prefix are left untouched.
   */
  private applyE5Prefix(text: string, kind: EmbeddingInputKind): string {
    if (!this.usesE5Prefix) return text;
    if (text.startsWith("query: ") || text.startsWith("passage: ")) return text;
    return `${kind === "query" ? "query: " : "passage: "}${text}`;
  }

  getInfo(): EmbeddingInfo {
    const neuralActive = Boolean(this.remoteModel);
    return {
      mode: neuralActive ? "neural" : "local-fallback",
      provider: neuralActive ? this.providerName : "local-fallback",
      model: neuralActive ? this.model : "local-feature-hash-2304",
      dimensions: this.dimensions,
      endpoint: this.endpoint,
    };
  }

  /**
   * Exposes this provider as an AI SDK `EmbeddingModelV2<string>` so Mastra
   * (`@mastra/memory`) can consume it without a bespoke adapter. The only
   * Matrix-specific logic is the E5 prefix and the local fallback, both of
   * which `embedBatch` already owns.
   */
  asEmbeddingModel(input: EmbeddingInputKind = "passage"): EmbeddingModel<string> {
    const info = this.getInfo();
    return {
      specificationVersion: "v2",
      provider: info.provider,
      modelId: info.model,
      maxEmbeddingsPerCall: 32,
      supportsParallelCalls: true,
      doEmbed: async ({ values }: { values: string[] }) => {
        const batch = await this.embedBatch(values, { input });
        const tokens = values.reduce(
          (sum, value) => sum + Math.max(1, Math.ceil(value.length / 4)),
          0,
        );
        return { embeddings: batch.vectors, usage: { tokens } };
      },
    };
  }

  async embed(text: string, options?: EmbeddingOptions): Promise<EmbeddingResult> {
    const res = await this.embedBatch([text], options);
    return {
      vector: res.vectors[0] ?? computeLocalEmbedding(text),
      provider: res.provider,
      model: res.model,
    };
  }

  async embedBatch(
    texts: string[],
    options?: EmbeddingOptions,
  ): Promise<BatchEmbeddingResult> {
    const kind: EmbeddingInputKind = options?.input ?? "passage";
    if (texts.length === 0) {
      const info = this.getInfo();
      return { vectors: [], provider: info.provider, model: info.model };
    }

    const localFallback = (): BatchEmbeddingResult => ({
      vectors: texts.map((text) => computeLocalEmbedding(text)),
      provider: "local-fallback",
      model: "local-feature-hash-2304",
    });

    if (!this.remoteModel) return localFallback();

    // The E5 prefix is part of the remote input, so "query:" and "passage:"
    // variants never collide.
    const values = texts.map((text) => this.applyE5Prefix((text ?? "").slice(0, 8000) || " ", kind));

    try {
      const { embeddings } = await embedMany({
        model: this.remoteModel,
        values,
        // A failed remote call degrades immediately to the local hash embedder
        // instead of blocking a chat turn on long retry backoff.
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(this.timeoutMs),
      });
      if (embeddings.length !== texts.length) {
        return localFallback();
      }
      return {
        vectors: embeddings.map((vector) => fitDimensions(vector, this.dimensions)),
        provider: this.providerName,
        model: this.model,
      };
    } catch {
      return localFallback();
    }
  }
}
