import { createHash } from "node:crypto";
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

const MAX_CACHE_ENTRIES = 256;
const BATCH_CHUNK_SIZE = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const FAILURE_COOLDOWN_MS = 30_000;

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
 * 1. Uses a real neural OpenAI-compatible `/embeddings` endpoint when a custom
 *    `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` is configured.
 * 2. Automatically falls back to zero-dependency 2304-dim `computeLocalEmbedding`
 *    when no endpoint is configured, offline, or on transient API error
 *    (with a 30s circuit-breaker cooldown).
 *
 * The default endpoint is the bundled `infra/mlx-embeddings/server.py` on
 * `:8081`, serving `mlx-community/embeddinggemma-2-8bit` (native 2304 dims).
 * mlx-embeddings applies EmbeddingGemma's task prompts server-side; DeepSeek
 * itself has no embeddings API, so none of the chat traffic is reused for
 * embeddings; when the local server is unavailable the provider falls back to
 * the built-in hash embedder.
 */
export class EmbeddingProvider {
  private readonly endpoint: string | null;
  private readonly apiKey: string | null;
  private readonly model: string;
  private readonly providerName: string;
  private readonly dimensions: number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, number[]>();
  private circuitOpenUntil = 0;

  constructor(config?: Partial<CoreConfig>) {
    this.dimensions = config?.EMBEDDING_DIMENSIONS ?? EMBEDDING_DIM;
    this.timeoutMs = config?.EMBEDDING_TIMEOUT_MS ?? DEFAULT_REQUEST_TIMEOUT_MS;

    const customBase = config?.EMBEDDING_BASE_URL?.trim();
    const customKey = config?.EMBEDDING_API_KEY?.trim();
    const hasCustomEndpoint = Boolean(customBase) && Boolean(customKey);

    if (hasCustomEndpoint && customBase) {
      this.endpoint = `${customBase.replace(/\/+$/, "")}/embeddings`;
      this.apiKey = customKey ?? null;
      this.model = config?.EMBEDDING_MODEL?.trim() || "text-embedding-3-small";
      this.providerName = "custom-embeddings";
    } else {
      this.endpoint = null;
      this.apiKey = null;
      this.model = "local-feature-hash-2304";
      this.providerName = "local-fallback";
    }
    // E5 models need "query: " / "passage: " prefixes (see EmbeddingInputKind).
    this.usesE5Prefix = /(^|[^a-z0-9])e5([^a-z0-9]|$)/i.test(this.model);
  }

  private readonly usesE5Prefix: boolean;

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
    const neuralActive = Boolean(this.endpoint) && Date.now() >= this.circuitOpenUntil;
    return {
      mode: neuralActive ? "neural" : "local-fallback",
      provider: neuralActive ? this.providerName : "local-fallback",
      model: neuralActive ? this.model : "local-feature-hash-2304",
      dimensions: this.dimensions,
      endpoint: this.endpoint,
    };
  }

  private cacheKey(text: string): string {
    return createHash("sha256").update(`${this.model}:${text}`).digest("hex");
  }

  private setCache(key: string, vec: number[]): void {
    this.cache.set(key, vec);
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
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

    const canCallRemote =
      Boolean(this.endpoint) && Boolean(this.apiKey) && Date.now() >= this.circuitOpenUntil;

    if (!canCallRemote || !this.endpoint || !this.apiKey) {
      return {
        vectors: texts.map((t) => computeLocalEmbedding(t)),
        provider: "local-fallback",
        model: "local-feature-hash-2304",
      };
    }

    const results: Array<number[] | null> = new Array(texts.length).fill(null);
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];

    for (let i = 0; i < texts.length; i++) {
      const text = (texts[i] ?? "").slice(0, 8000);
      // The E5 prefix is part of the remote input (and therefore of the cache
      // key), so "query:" and "passage:" variants never collide.
      const inputText = this.applyE5Prefix(text, kind);
      const key = this.cacheKey(inputText);
      const cached = this.cache.get(key);
      if (cached) {
        results[i] = cached;
      } else {
        missingIndices.push(i);
        missingTexts.push(inputText || " ");
      }
    }

    if (missingTexts.length === 0) {
      return {
        vectors: results.map((v, idx) => v ?? computeLocalEmbedding(texts[idx] ?? "")),
        provider: this.providerName,
        model: this.model,
      };
    }

    try {
      for (let start = 0; start < missingTexts.length; start += BATCH_CHUNK_SIZE) {
        const chunkTexts = missingTexts.slice(start, start + BATCH_CHUNK_SIZE);
        const chunkIndices = missingIndices.slice(start, start + BATCH_CHUNK_SIZE);

        const response = await fetch(this.endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${this.apiKey}`,
          },
          body: JSON.stringify({
            model: this.model,
            input: chunkTexts,
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (!response.ok) {
          throw new Error(`Embeddings HTTP ${response.status}`);
        }

        const payload = (await response.json()) as {
          data?: Array<{ index?: number; embedding?: number[] }>;
        };
        const data = payload.data ?? [];
        if (data.length !== chunkTexts.length) {
          throw new Error(`Embeddings length mismatch: expected ${chunkTexts.length}, got ${data.length}`);
        }

        // OpenAI-compatible responses include `index`
        const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
        for (let j = 0; j < sorted.length; j++) {
          const rawVec = sorted[j]?.embedding;
          const originalIdx = chunkIndices[j]!;
          const rawText = chunkTexts[j]!;
          if (!Array.isArray(rawVec) || rawVec.length === 0) {
            throw new Error("Invalid embedding vector returned");
          }
          const fitted = fitDimensions(rawVec, this.dimensions);
          results[originalIdx] = fitted;
          this.setCache(this.cacheKey(rawText), fitted);
        }
      }

      return {
        vectors: results.map((v, idx) => v ?? computeLocalEmbedding(texts[idx] ?? "")),
        provider: this.providerName,
        model: this.model,
      };
    } catch {
      this.circuitOpenUntil = Date.now() + FAILURE_COOLDOWN_MS;
      return {
        vectors: texts.map((t) => computeLocalEmbedding(t)),
        provider: "local-fallback",
        model: "local-feature-hash-2304",
      };
    }
  }
}
