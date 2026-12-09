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
  /** Aggregated 0..1 download progress, emitted by transformers.js v4. */
  fraction: number;
}

export interface WhisperClientEvents {
  onProgress?: (progress: WhisperProgress) => void;
  onReady?: (device: string) => void;
  onError?: (message: string) => void;
}

interface WorkerOutbound {
  type: "progress_total" | "ready" | "result" | "error";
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
  private ready = false;
  private readyPromise: Promise<string> | null = null;
  private readyResolve: ((device: string) => void) | null = null;
  private readyReject: ((err: Error) => void) | null = null;
  private transcribeQueue: Promise<unknown> = Promise.resolve();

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
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise<string>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
      this.worker ??= this.spawnWorker();
      this.worker.postMessage({ type: "load" });
    });
    return this.readyPromise;
  }

  /**
   * Transcribes 16kHz mono PCM audio. Calls are serialized so at most one
   * inference runs in the worker at a time.
   */
  transcribe(audio: Float32Array, language?: string): Promise<string> {
    if (!this.worker) return Promise.reject(new Error("Whisper worker 未启动"));
    const run = (): Promise<string> => {
      if (!this.worker) return Promise.reject(new Error("Whisper worker 已终止"));
      const id = this.nextId++;
      return new Promise<string>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        this.worker!.postMessage({ type: "transcribe", id, audio, language }, [audio.buffer]);
      });
    };
    const next = this.transcribeQueue.then(run, run);
    this.transcribeQueue = next.catch(() => undefined);
    return next;
  }

  terminate(): void {
    const err = new Error("Whisper worker 已终止");
    for (const pending of this.pending.values()) {
      pending.reject(err);
    }
    this.pending.clear();
    const rejectReady = this.readyReject;
    this.ready = false;
    this.readyPromise = null;
    this.readyResolve = null;
    this.readyReject = null;
    this.transcribeQueue = Promise.resolve();
    this.worker?.terminate();
    this.worker = null;
    rejectReady?.(err);
  }

  private spawnWorker(): Worker {
    const worker = new Worker(
      new URL("../workers/whisper.worker.ts", import.meta.url),
      { type: "module" },
    );
    worker.onmessage = (event: MessageEvent<WorkerOutbound>) => {
      const data = event.data;
      if (data.type === "progress_total" && data.total) {
        // Aggregate emitted by transformers.js v4; clamp for float jitter.
        const fraction = Math.min(1, (data.loaded ?? 0) / data.total);
        this.events.onProgress?.({ fraction });
        return;
      }
      if (data.type === "ready" && data.device) {
        this.ready = true;
        const resolve = this.readyResolve;
        this.readyResolve = null;
        this.readyReject = null;
        this.events.onReady?.(data.device);
        resolve?.(data.device);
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
        const reject = this.readyReject;
        this.readyPromise = null;
        this.readyResolve = null;
        this.readyReject = null;
        this.events.onError?.(message);
        reject?.(new Error(message));
      }
    };
    worker.onerror = () => {
      const message = "Whisper worker 启动失败";
      const err = new Error(message);
      for (const pending of this.pending.values()) {
        pending.reject(err);
      }
      this.pending.clear();
      const reject = this.readyReject;
      this.readyPromise = null;
      this.readyResolve = null;
      this.readyReject = null;
      this.events.onError?.(message);
      reject?.(err);
    };
    return worker;
  }
}
