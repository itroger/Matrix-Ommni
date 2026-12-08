/**
 * Typed main-thread client for the Whisper Web Worker
 * (`src/workers/whisper.worker.ts`).
 *
 * Owns the worker lifecycle: lazy spawn on first `load()`, reuse across
 * sessions, safe `terminate()` on teardown. The model stays in the
 * browser's Cache Storage, so after the first download everything —
 * weights fetch and inference — happens fully offline.
 */

export interface WhisperProgress {
  /** Aggregated 0..1 download progress across all model shards. */
  fraction: number;
}

export interface WhisperClientEvents {
  onProgress?: (progress: WhisperProgress) => void;
  onReady?: (device: string) => void;
  onError?: (message: string) => void;
}

interface WorkerOutbound {
  type: "progress" | "ready" | "result" | "error";
  file?: string;
  loaded?: number;
  total?: number;
  device?: string;
  id?: number;
  text?: string;
  message?: string;
}

type PendingTranscription = {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
};

export class WhisperClient {
  private worker: Worker | null = null;
  private events: WhisperClientEvents = {};
  private nextId = 1;
  private pending = new Map<number, PendingTranscription>();
  private fileTotals = new Map<string, { loaded: number; total: number }>();
  private ready = false;
  private readyPromise: Promise<string> | null = null;

  /** Whether the pipeline finished loading (cached model reuses instantly). */
  isReady(): boolean {
    return this.ready;
  }

  /**
   * Loads (or reuses the cached) Whisper model. Resolves with the active
   * device ("webgpu" | "wasm") once the pipeline is usable.
   */
  load(events: WhisperClientEvents = {}): Promise<string> {
    this.events = events;
    if (this.ready && this.readyPromise) return this.readyPromise;
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<string>((resolve, reject) => {
      const previousError = this.events.onError;
      const previousReady = this.events.onReady;
      this.events = {
        ...this.events,
        onReady: (device) => {
          this.ready = true;
          previousReady?.(device);
          resolve(device);
        },
        onError: (message) => {
          this.readyPromise = null;
          previousError?.(message);
          reject(new Error(message));
        },
      };
      this.worker ??= this.spawnWorker();
      this.worker.postMessage({ type: "load" });
    });
    return this.readyPromise;
  }

  /**
   * Transcribes 16kHz mono PCM audio. Safe to call concurrently; the
   * worker serializes inference and results are matched by request id.
   */
  transcribe(audio: Float32Array, language?: string): Promise<string> {
    if (!this.worker) throw new Error("Whisper worker 未启动");
    const id = this.nextId++;
    return new Promise<string>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker!.postMessage({ type: "transcribe", id, audio, language }, [audio.buffer]);
    });
  }

  terminate(): void {
    for (const pending of this.pending.values()) {
      pending.reject(new Error("Whisper worker 已终止"));
    }
    this.pending.clear();
    this.ready = false;
    this.readyPromise = null;
    this.fileTotals.clear();
    this.worker?.terminate();
    this.worker = null;
  }

  private spawnWorker(): Worker {
    const worker = new Worker(
      new URL("../workers/whisper.worker.ts", import.meta.url),
      { type: "module" },
    );
    worker.onmessage = (event: MessageEvent<WorkerOutbound>) => {
      const data = event.data;
      if (data.type === "progress" && data.file && data.total) {
        this.fileTotals.set(data.file, { loaded: data.loaded ?? 0, total: data.total });
        let loaded = 0;
        let total = 0;
        for (const shard of this.fileTotals.values()) {
          loaded += shard.loaded;
          total += shard.total;
        }
        this.events.onProgress?.({ fraction: total > 0 ? loaded / total : 0 });
        return;
      }
      if (data.type === "ready" && data.device) {
        this.events.onReady?.(data.device);
        return;
      }
      if (data.type === "result" && data.id !== undefined) {
        const pending = this.pending.get(data.id);
        if (pending) {
          this.pending.delete(data.id);
          pending.resolve(data.text ?? "");
        }
        return;
      }
      if (data.type === "error") {
        const message = data.message ?? "Whisper 识别失败";
        if (data.id !== undefined) {
          const pending = this.pending.get(data.id);
          if (pending) {
            this.pending.delete(data.id);
            pending.reject(new Error(message));
            return;
          }
        }
        this.events.onError?.(message);
      }
    };
    worker.onerror = () => {
      this.events.onError?.("Whisper worker 启动失败");
    };
    return worker;
  }
}
