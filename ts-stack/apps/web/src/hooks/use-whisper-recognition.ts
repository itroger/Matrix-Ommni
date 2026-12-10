import { useCallback, useEffect, useRef, useState } from "react";
import { createAudioCaptureNode } from "../lib/audio-capture-worklet.ts";
import { WhisperClient } from "../lib/whisper-client.ts";

/**
 * Offline voice input via Whisper (Transformers.js) running in a Web
 * Worker — no cloud speech service, works in Safari/Firefox where the
 * Web Speech API is unavailable, and fully offline after the first model
 * download (weights persist in the browser's Cache Storage).
 *
 * Same contract as `useSpeechRecognition`: `onUpdate(committed, interim)`
 * streams the live transcript while `onFinish(committed, reason)` fires
 * once when the session ends. Because Whisper decodes the whole session
 * buffer every pass, the live text self-corrects and `interim` stays "".
 *
 * Recording starts immediately on `start()`; the model loads in parallel,
 * so speech during the initial download is still transcribed.
 */

const TARGET_SAMPLE_RATE = 16000;
const CAPTURE_CHUNK_SIZE = 4096;
/** Cap recorded PCM buffer at 5 minutes to prevent unbounded memory growth. */
const MAX_RECORDING_SAMPLES = TARGET_SAMPLE_RATE * 60 * 5;
/** Re-transcribe the full session buffer on this cadence (ms). */
const LIVE_TICK_MS = 1800;
/** Whisper hallucination artifacts on silent audio — dropped from output. */
const HALLUCINATION_PATTERN =
  /(\[BLANK_AUDIO\]|\(背景音乐\)|\(音乐\)|谢谢观看|字幕由|请订阅|…|\.{3,}|。{3,})\s*/g;

/**
 * Module-level singleton worker client so React StrictMode remounts and
 * component remounts reuse the loaded Whisper model instead of leaking a new
 * Web Worker on every mount.
 */
let sharedWhisperClient: WhisperClient | null = null;
function getSharedWhisperClient(): WhisperClient {
  sharedWhisperClient ??= new WhisperClient();
  return sharedWhisperClient;
}

export interface UseWhisperRecognitionOptions {
  /** BCP-47 tag, defaults to Simplified Chinese. */
  lang?: string;
  onUpdate?: (committed: string, interim: string) => void;
  onFinish?: (committed: string, reason: "stopped" | "error") => void;
  onLoadingChange?: (loading: boolean) => void;
}

export interface UseWhisperRecognitionResult {
  /** Always true — Whisper runs wherever Web Workers + WASM do. */
  supported: boolean;
  /** Whether a recognition session is active (model may still be loading). */
  listening: boolean;
  /** True while the Whisper model is downloading/compiling. */
  loading: boolean;
  /** Aggregated model download progress, 0..1 (meaningful while loading). */
  progress: number;
  error: string | null;
  start: () => void;
  stop: () => void;
  toggle: () => void;
}

interface MicSession {
  context: AudioContext;
  stream: MediaStream;
  mediaSource: MediaStreamAudioSourceNode;
  processor: AudioWorkletNode;
  mute: GainNode;
}

export function useWhisperRecognition({
  lang = "zh-CN",
  onUpdate,
  onFinish,
  onLoadingChange,
}: UseWhisperRecognitionOptions = {}): UseWhisperRecognitionResult {
  const [listening, setListening] = useState(false);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;
  const onLoadingChangeRef = useRef(onLoadingChange);
  onLoadingChangeRef.current = onLoadingChange;

  const micRef = useRef<MicSession | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const chunkSamplesRef = useRef(0);
  const listeningRef = useRef(false);
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const committedRef = useRef("");
  const lastTranscribedSamplesRef = useRef(0);
  const transcribingRef = useRef(false);
  const sessionSeqRef = useRef(0);

  /** Ensure the model is loading; resolves when the pipeline is ready. */
  const ensureModel = useCallback(() => {
    const client = getSharedWhisperClient();
    const ready = client.load({
      onProgress: ({ fraction }) => setProgress(fraction),
      onReady: () => {
        setProgress(1);
        setLoading(false);
        onLoadingChangeRef.current?.(false);
      },
      onError: (message) => {
        setLoading(false);
        onLoadingChangeRef.current?.(false);
        setError(message);
      },
    });
    if (!client.isReady()) {
      setLoading(true);
      setProgress(0);
      onLoadingChangeRef.current?.(true);
    }
    return ready;
  }, []);

  const teardownMic = useCallback(() => {
    const mic = micRef.current;
    micRef.current = null;
    if (!mic) return;
    mic.processor.port.postMessage("stop");
    mic.processor.port.onmessage = null;
    try {
      mic.mediaSource.disconnect();
      mic.processor.disconnect();
      mic.mute.disconnect();
      mic.stream.getTracks().forEach((track) => track.stop());
    } catch {
      // Nodes already torn down
    }
    void mic.context.close().catch(() => undefined);
  }, []);

  const concatChunks = useCallback((): Float32Array | null => {
    if (chunkSamplesRef.current === 0) return null;
    const merged = new Float32Array(chunkSamplesRef.current);
    let offset = 0;
    for (const chunk of chunksRef.current) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    // Latest pass wins: Whisper re-decodes everything and self-corrects.
    return merged;
  }, []);

  /**
   * Full-buffer transcription: Whisper re-decodes everything each pass,
   * so the newest result is authoritative and self-corrects earlier text.
   */
  const runTranscription = useCallback(
    async (expectedSeq: number, allowAfterStop = false): Promise<string> => {
      const audio = concatChunks();
      if (!audio) return committedRef.current;
      const sampleCountAtStart = chunkSamplesRef.current;
      transcribingRef.current = true;
      try {
        const text = await getSharedWhisperClient().transcribe(audio, lang);
        if (expectedSeq !== sessionSeqRef.current) return committedRef.current;
        if (!allowAfterStop && !listeningRef.current) return committedRef.current;
        lastTranscribedSamplesRef.current = sampleCountAtStart;
        committedRef.current = cleanWhisperText(text);
        if (listeningRef.current) {
          onUpdateRef.current?.(committedRef.current, "");
        }
        return committedRef.current;
      } finally {
        transcribingRef.current = false;
      }
    },
    [concatChunks, lang],
  );

  const finishSession = useCallback(
    async (reason: "stopped" | "error") => {
      if (!listeningRef.current) return;
      const activeSeq = sessionSeqRef.current;
      listeningRef.current = false;
      setListening(false);
      if (tickTimerRef.current) {
        clearInterval(tickTimerRef.current);
        tickTimerRef.current = null;
      }
      teardownMic();
      let committed = committedRef.current;
      if (
        reason === "stopped" &&
        chunkSamplesRef.current > lastTranscribedSamplesRef.current &&
        getSharedWhisperClient().isReady()
      ) {
        // Tail audio not yet transcribed — decode it before finishing.
        try {
          committed = await runTranscription(activeSeq, true);
        } catch {
          // Keep the last good transcript
        }
      }
      if (activeSeq !== sessionSeqRef.current) return;
      committedRef.current = "";
      chunksRef.current = [];
      chunkSamplesRef.current = 0;
      lastTranscribedSamplesRef.current = 0;
      onFinishRef.current?.(committed, reason);
    },
    [runTranscription, teardownMic],
  );

  const start = useCallback(() => {
    if (listeningRef.current) return;
    const seq = ++sessionSeqRef.current;
    setError(null);
    committedRef.current = "";
    chunksRef.current = [];
    chunkSamplesRef.current = 0;
    lastTranscribedSamplesRef.current = 0;
    listeningRef.current = true;
    setListening(true);
    void ensureModel().catch(() => undefined);

    void navigator.mediaDevices
      .getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      })
      .then(async (stream) => {
        if (!listeningRef.current || seq !== sessionSeqRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const AudioContextCtor =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        // 16k where honored (Chrome/Firefox); Safari falls back and we
        // downsample manually per chunk.
        const context = new AudioContextCtor({ sampleRate: TARGET_SAMPLE_RATE });
        const mediaSource = context.createMediaStreamSource(stream);
        const mute = context.createGain();
        mute.gain.value = 0;
        try {
          const processor = await createAudioCaptureNode(context, CAPTURE_CHUNK_SIZE);
          if (!listeningRef.current || seq !== sessionSeqRef.current) {
            processor.disconnect();
            mediaSource.disconnect();
            mute.disconnect();
            stream.getTracks().forEach((track) => track.stop());
            void context.close().catch(() => undefined);
            return;
          }
          mediaSource.connect(processor);
          processor.connect(mute);
          mute.connect(context.destination);
          processor.port.onmessage = (event: MessageEvent) => {
            if (!listeningRef.current) return;
            const remaining = MAX_RECORDING_SAMPLES - chunkSamplesRef.current;
            if (remaining <= 0) return;
            const input = event.data as Float32Array;
            const rate = context.sampleRate;
            const downsampled =
              rate === TARGET_SAMPLE_RATE
                ? new Float32Array(input)
                : resampleLinear(input, rate, TARGET_SAMPLE_RATE);
            if (downsampled.length === 0) return;
            const bounded =
              downsampled.length > remaining ? downsampled.subarray(0, remaining) : downsampled;
            chunksRef.current.push(bounded);
            chunkSamplesRef.current += bounded.length;
          };
          micRef.current = { context, stream, mediaSource, processor, mute };
        } catch (error) {
          mediaSource.disconnect();
          mute.disconnect();
          stream.getTracks().forEach((track) => track.stop());
          void context.close().catch(() => undefined);
          throw error;
        }
      })
      .catch((error: unknown) => {
        if (seq !== sessionSeqRef.current) return;
        setError(
          error instanceof Error && error.message.includes("AudioWorklet")
            ? "当前浏览器不支持语音采集（AudioWorklet）"
            : "麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试",
        );
        void finishSession("error");
      });

    if (tickTimerRef.current) clearInterval(tickTimerRef.current);
    tickTimerRef.current = setInterval(() => {
      if (!listeningRef.current) return;
      if (transcribingRef.current) return;
      if (chunkSamplesRef.current === lastTranscribedSamplesRef.current) return;
      if (!getSharedWhisperClient().isReady()) return;
      void runTranscription(seq).catch(() => undefined);
    }, LIVE_TICK_MS);
  }, [ensureModel, finishSession, runTranscription]);

  const stop = useCallback(() => {
    if (!listeningRef.current) return;
    void finishSession("stopped");
  }, [finishSession]);

  const toggle = useCallback(() => {
    if (listeningRef.current) stop();
    else start();
  }, [start, stop]);

  // Cleanup on unmount (React strict-mode remounts included).
  useEffect(() => {
    return () => {
      sessionSeqRef.current += 1;
      listeningRef.current = false;
      if (tickTimerRef.current) {
        clearInterval(tickTimerRef.current);
        tickTimerRef.current = null;
      }
      teardownMic();
      // Keep the shared singleton worker (and its cached model) alive across
      // remounts; only the per-mount audio session is torn down.
    };
  }, [teardownMic]);

  return { supported: true, listening, loading, progress, error, start, stop, toggle };
}

/** Linear-interpolation resample to 16kHz (in place per chunk). */
export function resampleLinear(input: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const length = Math.floor(input.length / ratio);
  if (length === 0) return new Float32Array(0);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const frac = position - index;
    const a = input[index] ?? 0;
    const b = input[index + 1] ?? a;
    output[i] = a + (b - a) * frac;
  }
  return output;
}

/** Strip Whisper hallucination artifacts and tidy CJK spacing. */
export function cleanWhisperText(text: string): string {
  return text
    .replace(HALLUCINATION_PATTERN, "")
    // A hallucination sentence leaves orphan trailing punctuation behind —
    // drop it so silence never leaks stray "。" / "," into the draft.
    .replace(/^[。，,.\s]+/, "")
    .replace(/[。，,\s]+$/, "")
    .replace(/([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])\s+(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/g, "$1")
    .trim();
}
