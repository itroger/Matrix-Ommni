import type { Mastra } from "@mastra/core";
import { InMemoryServerCache, type MastraServerCache } from "@mastra/core/cache";
import {
  convertFullStreamChunkToUIMessageStream,
  convertMastraChunkToAISDKv5,
  createReplayStream,
  smoothStream,
  withStreamCaching,
  type ChunkType,
  type SmoothStreamOptions,
} from "@mastra/core/stream";

export type VNextStreamFormat = "mastra" | "aisdk-v5" | "ui-message";

export interface VNextSmoothConfig {
  delayInMs?: number | null;
  chunking?: "word" | "line";
}

export interface CachedStreamMeta {
  runId: string;
  format: VNextStreamFormat;
  modelId?: string;
  provider?: string;
  createdAt: string;
}

const MAX_CACHED_STREAMS = 50;

/**
 * Manages cached VNext streams using `@mastra/core/stream`'s `withStreamCaching`
 * and `createReplayStream` backed by `Mastra.getServerCache()`.
 */
export class VNextStreamReplayRegistry {
  private readonly cache: MastraServerCache;
  private readonly entries = new Map<string, CachedStreamMeta>();

  constructor(mastra?: Mastra, cache?: MastraServerCache) {
    this.cache = cache ?? mastra?.getServerCache() ?? new InMemoryServerCache();
  }

  private chunkCacheKey(runId: string): string {
    return `vnext-stream:${runId}`;
  }

  private metaCacheKey(runId: string): string {
    return `vnext-stream-meta:${runId}`;
  }

  /**
   * Attaches `@mastra/core/stream`'s `withStreamCaching` transform to a VNext
   * `ReadableStream<ChunkType>`, caching every chunk under `runId` in
   * `Mastra.getServerCache()` for replay.
   */
  attachCaching<TOutput = undefined>(
    runId: string,
    source: ReadableStream<ChunkType<TOutput>>,
    meta: Omit<CachedStreamMeta, "runId" | "createdAt">,
  ): ReadableStream<ChunkType<TOutput>> {
    const caching = withStreamCaching<ChunkType<TOutput>>({
      cache: this.cache,
      cacheKey: this.chunkCacheKey(runId),
    });

    const fullMeta: CachedStreamMeta = {
      runId,
      createdAt: new Date().toISOString(),
      ...meta,
    };
    this.entries.set(runId, fullMeta);
    void this.cache.set(this.metaCacheKey(runId), fullMeta).catch(() => {});

    // Evict oldest entries when exceeding cap
    while (this.entries.size > MAX_CACHED_STREAMS) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.entries.delete(oldestKey);
      void this.cache.delete(this.chunkCacheKey(oldestKey)).catch(() => {});
      void this.cache.delete(this.metaCacheKey(oldestKey)).catch(() => {});
    }

    return source.pipeThrough(caching.pipeThrough());
  }

  getMetadata(runId: string): CachedStreamMeta | undefined {
    return this.entries.get(runId);
  }

  listCachedStreams(): CachedStreamMeta[] {
    return Array.from(this.entries.values());
  }

  private async resolveMetadata(runId: string): Promise<CachedStreamMeta | undefined> {
    const local = this.entries.get(runId);
    if (local) return local;
    const cached = await this.cache.get(this.metaCacheKey(runId)).catch(() => undefined);
    if (cached && typeof cached === "object" && "runId" in cached) {
      return cached as CachedStreamMeta;
    }
    return undefined;
  }

  async getHistory(runId: string, offset = 0): Promise<ChunkType<any>[] | null> {
    const meta = await this.resolveMetadata(runId);
    if (!meta) return null;
    const chunks = await this.cache.listFromTo(this.chunkCacheKey(runId), offset);
    return (chunks as ChunkType<any>[] | undefined) ?? [];
  }

  /**
   * Builds a `ReadableStream` that replays cached chunks for `runId` via
   * `@mastra/core/stream`'s `createReplayStream()`.
   */
  async createReplay(
    runId: string,
    offset = 0,
  ): Promise<{ meta: CachedStreamMeta; stream: ReadableStream<ChunkType<any>> } | null> {
    const meta = await this.resolveMetadata(runId);
    if (!meta) return null;
    const history = (await this.getHistory(runId, offset)) ?? [];
    const closedLive = new ReadableStream<ChunkType<any>>({
      start(controller) {
        controller.close();
      },
    });
    const stream = createReplayStream<ChunkType<any>>({
      history,
      liveSource: closedLive,
    });
    return { meta, stream };
  }
}

/**
 * Converts a single Mastra VNext `ChunkType` into the requested wire format:
 * - `"mastra"`: native Mastra VNext chunk (with `type`, `runId`, `from`, `payload`)
 * - `"aisdk-v5"`: AI SDK v5 `TextStreamPart` / `ObjectStreamPart` via `convertMastraChunkToAISDKv5`
 * - `"ui-message"`: AI SDK v5 UI Message stream chunk via `convertFullStreamChunkToUIMessageStream`
 */
export function adaptVNextChunk<TOutput = undefined>(
  chunk: ChunkType<TOutput>,
  format: VNextStreamFormat,
  options?: { responseMessageId?: string; sendReasoning?: boolean; sendSources?: boolean },
): unknown | undefined {
  if (format === "mastra") {
    return chunk;
  }

  const aiSdkChunk = convertMastraChunkToAISDKv5({ chunk, mode: "stream" });
  if (!aiSdkChunk) return undefined;

  if (format === "aisdk-v5") {
    return aiSdkChunk;
  }

  // `ui-message` format: convert AI SDK v5 stream part to UIMessageChunk
  return convertFullStreamChunkToUIMessageStream({
    part: aiSdkChunk as Parameters<typeof convertFullStreamChunkToUIMessageStream>[0]["part"],
    sendReasoning: options?.sendReasoning ?? true,
    sendSources: options?.sendSources ?? true,
    sendStart: true,
    sendFinish: true,
    responseMessageId: options?.responseMessageId,
    onError: (err) => (err instanceof Error ? err.message : String(err)),
  });
}

export interface VNextPipelineOptions {
  format?: VNextStreamFormat;
  smooth?: boolean | VNextSmoothConfig;
  cacheForReplay?: boolean;
  runId?: string;
  modelId?: string;
  provider?: string;
  responseMessageId?: string;
  replayRegistry?: VNextStreamReplayRegistry;
}

/**
 * Wraps a Mastra VNext `fullStream` (`ReadableStream<ChunkType>`) with optional:
 * 1. `smoothStream()` text/reasoning pacing transform (`@mastra/core/stream`)
 * 2. `withStreamCaching()` replay capture (`@mastra/core/stream`)
 * 3. Format adaptation (`mastra` | `aisdk-v5` | `ui-message`)
 */
export function buildVNextStreamPipeline<TOutput = undefined>(
  fullStream: ReadableStream<ChunkType<TOutput>>,
  options: VNextPipelineOptions = {},
): {
  runId: string;
  format: VNextStreamFormat;
  cached: boolean;
  stream: AsyncIterable<unknown>;
} {
  const runId = options.runId ?? crypto.randomUUID();
  const format: VNextStreamFormat = options.format ?? "mastra";

  let currentStream: ReadableStream<ChunkType<TOutput>> = fullStream;

  if (options.smooth) {
    const smoothOpts: SmoothStreamOptions =
      typeof options.smooth === "object"
        ? {
            delayInMs: options.smooth.delayInMs ?? 10,
            chunking: options.smooth.chunking ?? "word",
          }
        : { delayInMs: 10, chunking: "word" };
    currentStream = currentStream.pipeThrough(
      smoothStream<TOutput>(smoothOpts) as unknown as ReadableWritablePair<
        ChunkType<TOutput>,
        ChunkType<TOutput>
      >,
    );
  }

  let cached = false;
  if (options.cacheForReplay && options.replayRegistry) {
    currentStream = options.replayRegistry.attachCaching(runId, currentStream, {
      format,
      modelId: options.modelId,
      provider: options.provider,
    });
    cached = true;
  }

  async function* iterate(): AsyncGenerator<unknown> {
    const reader = currentStream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const adapted = adaptVNextChunk(value, format, {
          responseMessageId: options.responseMessageId,
        });
        if (adapted !== undefined) {
          yield adapted;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  return {
    runId,
    format,
    cached,
    stream: iterate(),
  };
}
