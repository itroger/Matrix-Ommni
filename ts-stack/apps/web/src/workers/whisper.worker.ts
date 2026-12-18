/**
 * Whisper ASR worker (Transformers.js, fully offline after first download).
 *
 * Runs `@huggingface/transformers` inside a dedicated Web Worker so the
 * multi-hundred-MB ONNX runtime never blocks the UI thread. Model weights
 * are fetched from the HF Hub once and cached by the browser's Cache
 * Storage (transformers.js handles this automatically), so every session
 * after the first runs with zero network traffic.
 *
 * Protocol (main thread <-> worker):
 *   -> { type: "load", modelId?: string }        begin model init
 *   <- { type: "progress_total", loaded, total } aggregate download progress
 *   <- { type: "ready", device }                  pipeline usable
 *   -> { type: "transcribe", id, audio, language? } Float32Array PCM 16k
 *   <- { type: "result", id, text }               transcription
 *   <- { type: "error", id?, message }           fatal pipeline error
 */

import { type AutomaticSpeechRecognitionPipeline, env, pipeline } from "@huggingface/transformers";

interface LoadMessage {
  type: "load";
  modelId?: string;
}

interface TranscribeMessage {
  type: "transcribe";
  id: number;
  audio: Float32Array;
  language?: string;
}

type InboundMessage = LoadMessage | TranscribeMessage;

// DOM lib types `self` as a Window; inside a module worker it's a
// DedicatedWorkerGlobalScope. Cast through unknown to bridge the two.
const workerSelf = self as unknown as {
  onmessage: ((event: MessageEvent<InboundMessage>) => void) | null;
  postMessage(message: unknown): void;
};

const DEFAULT_MODEL = "onnx-community/whisper-base";

// WebGPU prefers a precise encoder (fp16/fp32 works best) with a quantized
// merged decoder; plain WASM gets fully quantized q8 graphs.
const WEBGPU_DTYPE = { encoder_model: "fp32", decoder_model_merged: "q8" } as const;
const WASM_DTYPE = "q8" as const;

// transformers.js downloads weights itself; nested wasm-proxy workers are
// unnecessary (and fragile) inside our own dedicated worker.
env.allowLocalModels = false;

let asr: AutomaticSpeechRecognitionPipeline | null = null;
let loadPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;
let transcribeChain: Promise<void> = Promise.resolve();

async function detectWebgpu(): Promise<boolean> {
  if (typeof navigator === "undefined" || !("gpu" in navigator)) return false;
  try {
    const gpu = (navigator as unknown as { gpu: { requestAdapter(): Promise<unknown> } }).gpu;
    const adapter = await gpu.requestAdapter();
    return adapter !== null && adapter !== undefined;
  } catch {
    return false;
  }
}

async function loadPipeline(
  modelId: string,
): Promise<{ pipeline: AutomaticSpeechRecognitionPipeline; device: string }> {
  const useWebgpu = await detectWebgpu();
  const device = useWebgpu ? "webgpu" : "wasm";
  const options: Parameters<typeof pipeline>[2] = {
    device,
    dtype: useWebgpu ? WEBGPU_DTYPE : WASM_DTYPE,
    // transformers.js v4 wraps this callback and emits `progress_total`
    // events with byte-accurate progress aggregated across ALL files of the
    // pipeline (weights, tokenizer, config, …) — no manual shard bookkeeping.
    progress_callback: (info: { status?: string; loaded?: number; total?: number }) => {
      if (info.status === "progress_total" && info.total) {
        workerSelf.postMessage({
          type: "progress_total",
          loaded: info.loaded ?? 0,
          total: info.total,
        });
      }
    },
  };
  const loaded = await pipeline("automatic-speech-recognition", modelId, options);
  return { pipeline: loaded, device };
}

function ensurePipeline(modelId?: string): Promise<AutomaticSpeechRecognitionPipeline> {
  if (asr) return Promise.resolve(asr);
  if (!loadPromise) {
    loadPromise = loadPipeline(modelId ?? DEFAULT_MODEL)
      .then(({ pipeline: loaded, device }) => {
        asr = loaded;
        workerSelf.postMessage({ type: "ready", device });
        return loaded;
      })
      .catch((err: unknown) => {
        loadPromise = null;
        throw err;
      });
  }
  return loadPromise;
}

/** BCP-47 -> Whisper language id (only the languages this app ships UI for). */
function whisperLanguage(lang?: string): string | undefined {
  if (!lang) return undefined;
  const base = lang.split("-")[0]!.toLowerCase();
  if (base === "zh") return "chinese";
  if (base === "en") return "english";
  return base;
}

workerSelf.onmessage = (event: MessageEvent<InboundMessage>) => {
  const message = event.data;
  if (message.type === "load") {
    ensurePipeline(message.modelId).catch((err: unknown) => {
      workerSelf.postMessage({
        type: "error",
        message: err instanceof Error ? err.message : "Whisper 模型加载失败",
      });
    });
    return;
  }
  if (message.type === "transcribe") {
    // Serialize inference on the worker side so ONNX/WebGPU sessions never
    // overlap even if multiple transcribe messages are queued back-to-back.
    transcribeChain = transcribeChain.then(() =>
      ensurePipeline()
        .then(async (active) => {
          const output = await active(message.audio, {
            language: whisperLanguage(message.language),
            task: "transcribe",
            chunk_length_s: 30,
            stride_length_s: 5,
            return_timestamps: false,
          });
          const text = Array.isArray(output) ? (output[0]?.text ?? "") : (output.text ?? "");
          workerSelf.postMessage({ type: "result", id: message.id, text });
        })
        .catch((err: unknown) => {
          workerSelf.postMessage({
            type: "error",
            id: message.id,
            message: err instanceof Error ? err.message : "Whisper 识别失败",
          });
        }),
    );
  }
};
