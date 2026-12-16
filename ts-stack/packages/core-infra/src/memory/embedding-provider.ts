import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { EmbeddingModelV2 } from "@ai-sdk/provider";
import { embedMany } from "ai";
import type { CoreConfig } from "../config.ts";
import type { MLXSerialQueue, QueuePriority } from "../llm/mlx-queue.ts";
import { computeLocalEmbedding, EMBEDDING_DIM } from "./local-embedder.ts";

export interface EmbeddingInfo {
  mode: "neural" | "local-fallback";
  provider: string;
  model: string;
  dimensions: number;
  endpoint: string | null;
}

export interface EmbeddingVectorSpace {
  mode: "neural" | "local-fallback";
  provider: string;
  model: string;
  dimensions: number;
  key: string;
}

/**
 * Semantic role of an embedding input. The bundled mlx-embeddings server owns
 * EmbeddingGemma's task prompts, so Matrix never prefixes the text itself.
 */
export type EmbeddingInputKind = "query" | "passage";

export interface EmbeddingOptions {
  /** Defaults to `"passage"` (storage). Retrieval callers must pass `"query"`. */
  input?: EmbeddingInputKind;
  /**
   * When `false` and a neural endpoint is configured, throws on remote failure
   * instead of degrading to `local-feature-hash-2304`. Vector indexes MUST pass
   * `allowFallback: false` to prevent cross-space vector pollution.
   */
  allowFallback?: boolean;
  /** Optional priority when serialized through the shared local MLX queue. */
  priority?: QueuePriority;
  /** Optional cancellation signal propagated to queue wait and HTTP request. */
  signal?: AbortSignal;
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
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function isLoopbackUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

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

function validateAndNormalizeVector(
  vec: number[],
  expectedDim: number,
  strictDimensions: boolean,
): number[] {
  if (vec.length === expectedDim) return normalizeL2(vec);
  if (strictDimensions) {
    throw new Error(
      `Embedding dimension mismatch: expected ${expectedDim}, got ${vec.length}. ` +
        "Refusing to truncate or zero-pad incompatible vector spaces.",
    );
  }
  // Legacy non-strict fallback path for non-index callers only.
  if (vec.length > expectedDim) return normalizeL2(vec.slice(0, expectedDim));
  const padded = new Array<number>(expectedDim).fill(0);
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
 *    embedder when no endpoint is configured or a request fails (only when
 *    `allowFallback !== false`).
 *
 * When targeting a local loopback endpoint (`infra/mlx-embeddings/server.py`
 * on `:8081`) and a shared `MLXSerialQueue` is supplied, local embedding calls
 * coordinate through the unified Apple Silicon memory queue so they never
 * contend with heavy LLM/FLUX workloads.
 */
export class EmbeddingProvider {
  private readonly endpoint: string | null;
  private readonly isLocalEndpoint: boolean;
  private readonly model: string;
  private readonly providerName: string;
  private readonly dimensions: number;
  private readonly timeoutMs: number;
  private readonly remoteModel: EmbeddingModelV2<string> | null;
  private readonly mlxQueue?: MLXSerialQueue;

  constructor(config?: Partial<CoreConfig>, mlxQueue?: MLXSerialQueue) {
    this.dimensions = config?.EMBEDDING_DIMENSIONS ?? EMBEDDING_DIM;
    this.timeoutMs = config?.EMBEDDING_TIMEOUT_MS ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.mlxQueue = mlxQueue;

    const customBase = config?.EMBEDDING_BASE_URL?.trim();
    const customKey = config?.EMBEDDING_API_KEY?.trim();
    const hasCustomEndpoint = Boolean(customBase) && Boolean(customKey);

    if (hasCustomEndpoint && customBase) {
      const baseURL = customBase.replace(/\/+$/, "");
      const modelId = config?.EMBEDDING_MODEL?.trim() || "text-embedding-3-small";
      this.endpoint = `${baseURL}/embeddings`;
      this.isLocalEndpoint = isLoopbackUrl(baseURL);
      this.model = modelId;
      this.providerName = "custom-embeddings";
      this.remoteModel = createOpenAICompatible({
        name: "matrix-embeddings",
        baseURL,
        apiKey: customKey,
      }).textEmbeddingModel(modelId);
    } else {
      this.endpoint = null;
      this.isLocalEndpoint = false;
      this.model = "local-feature-hash-2304";
      this.providerName = "local-fallback";
      this.remoteModel = null;
    }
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
   * Returns a deterministic descriptor identifying the active embedding vector
   * space (`mode:provider:model:dimensions`) so indexes never mix incompatible
   * embeddings.
   */
  getVectorSpace(): EmbeddingVectorSpace {
    const info = this.getInfo();
    return {
      mode: info.mode,
      provider: info.provider,
      model: info.model,
      dimensions: info.dimensions,
      key: `${info.mode}:${info.provider}:${info.model}:${info.dimensions}`,
    };
  }

  /**
   * Exposes this provider as an AI SDK `EmbeddingModelV2<string>` so Mastra
   * (`@mastra/memory`, `@mastra/rag`) can consume it directly. When a neural
   * endpoint is configured, fallback to local-hash is disabled so persistent
   * neural vector indexes are never polluted.
   */
  asEmbeddingModel(input: EmbeddingInputKind = "passage"): EmbeddingModelV2<string> {
    const info = this.getInfo();
    return {
      specificationVersion: "v2",
      provider: info.provider,
      modelId: info.model,
      maxEmbeddingsPerCall: 32,
      supportsParallelCalls: !this.isLocalEndpoint,
      doEmbed: async ({ values, abortSignal }: { values: string[]; abortSignal?: AbortSignal }) => {
        const batch = await this.embedBatch(values, {
          input,
          allowFallback: info.mode === "local-fallback",
          priority: input === "query" ? "interactive-embed" : "background-memory",
          signal: abortSignal,
        });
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

  async embedBatch(texts: string[], options?: EmbeddingOptions): Promise<BatchEmbeddingResult> {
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

    const values = texts.map((text) => (text ?? "").slice(0, 8000) || " ");
    const allowFallback = options?.allowFallback ?? true;

    const executeRemote = async () => {
      const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
      const abortSignal = options?.signal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      return embedMany({
        model: this.remoteModel!,
        values,
        maxRetries: 0,
        abortSignal,
      });
    };

    try {
      const { embeddings } =
        this.isLocalEndpoint && this.mlxQueue
          ? await this.mlxQueue.enqueue(`embedding:${kind}(${values.length})`, executeRemote, {
              priority: options?.priority ?? "interactive-embed",
              workload: "embedding",
              queueTimeoutMs: this.timeoutMs,
              signal: options?.signal,
            })
          : await executeRemote();

      if (embeddings.length !== texts.length) {
        if (!allowFallback) {
          throw new Error(
            `Neural embedding endpoint (${this.model}) returned ${embeddings.length} vectors for ${texts.length} inputs`,
          );
        }
        return localFallback();
      }
      return {
        vectors: embeddings.map((vector) =>
          validateAndNormalizeVector(vector, this.dimensions, !allowFallback),
        ),
        provider: this.providerName,
        model: this.model,
      };
    } catch (err) {
      if (!allowFallback) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Neural embedding endpoint (${this.model}) is unavailable (${msg}); refusing to degrade to local-fallback`,
        );
      }
      return localFallback();
    }
  }
}
