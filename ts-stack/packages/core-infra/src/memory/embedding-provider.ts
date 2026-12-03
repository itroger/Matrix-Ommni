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
const REQUEST_TIMEOUT_MS = 10_000;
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
 * 1. Uses a real neural OpenAI-compatible `/embeddings` endpoint (Vercel AI Gateway
 *    `openai/text-embedding-3-small` or custom `EMBEDDING_BASE_URL`) when configured.
 * 2. Automatically falls back to zero-dependency 1536-dim `computeLocalEmbedding`
 *    when offline or on transient API error (with a 30s circuit-breaker cooldown).
 */
export class EmbeddingProvider {
  private readonly endpoint: string | null;
  private readonly apiKey: string | null;
  private readonly model: string;
  private readonly providerName: string;
  private readonly dimensions: number;
  private readonly cache = new Map<string, number[]>();
  private circuitOpenUntil = 0;

  constructor(config?: Partial<CoreConfig>) {
    this.dimensions = config?.EMBEDDING_DIMENSIONS ?? EMBEDDING_DIM;

    const customBase = config?.EMBEDDING_BASE_URL?.trim();
    const customKey = config?.EMBEDDING_API_KEY?.trim();
    const hasCustomEndpoint =
      Boolean(customBase) &&
      customBase !== "http://127.0.0.1:8080/v1" &&
      Boolean(customKey);

    const gatewayKey = config?.AI_GATEWAY_API_KEY?.trim();
    const gatewayBase = (config?.AI_GATEWAY_BASE_URL ?? "https://ai-gateway.vercel.sh/v1").replace(
      /\/+$/,
      "",
    );

    if (hasCustomEndpoint && customBase) {
      this.endpoint = `${customBase.replace(/\/+$/, "")}/embeddings`;
      this.apiKey = customKey ?? null;
      this.model = config?.EMBEDDING_MODEL?.trim() || "text-embedding-3-small";
      this.providerName = "custom-embeddings";
    } else if (gatewayKey) {
      this.endpoint = `${gatewayBase}/embeddings`;
      this.apiKey = gatewayKey;
      const configuredModel = config?.EMBEDDING_MODEL?.trim();
      this.model =
        configuredModel && configuredModel.includes("/")
          ? configuredModel
          : "openai/text-embedding-3-small";
      this.providerName = "vercel-ai-gateway";
    } else {
      this.endpoint = null;
      this.apiKey = null;
      this.model = "local-feature-hash-1536";
      this.providerName = "local-fallback";
    }
  }

  getInfo(): EmbeddingInfo {
    const neuralActive = Boolean(this.endpoint) && Date.now() >= this.circuitOpenUntil;
    return {
      mode: neuralActive ? "neural" : "local-fallback",
      provider: neuralActive ? this.providerName : "local-fallback",
      model: neuralActive ? this.model : "local-feature-hash-1536",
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

  async embed(text: string): Promise<EmbeddingResult> {
    const res = await this.embedBatch([text]);
    return {
      vector: res.vectors[0] ?? computeLocalEmbedding(text),
      provider: res.provider,
      model: res.model,
    };
  }

  async embedBatch(texts: string[]): Promise<BatchEmbeddingResult> {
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
        model: "local-feature-hash-1536",
      };
    }

    const results: Array<number[] | null> = new Array(texts.length).fill(null);
    const missingIndices: number[] = [];
    const missingTexts: string[] = [];

    for (let i = 0; i < texts.length; i++) {
      const text = (texts[i] ?? "").slice(0, 8000);
      const key = this.cacheKey(text);
      const cached = this.cache.get(key);
      if (cached) {
        results[i] = cached;
      } else {
        missingIndices.push(i);
        missingTexts.push(text || " ");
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
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
        model: "local-feature-hash-1536",
      };
    }
  }
}
