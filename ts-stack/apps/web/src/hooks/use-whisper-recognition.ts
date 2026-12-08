import { useCallback, useEffect, useRef, useState } from "react";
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
const SCRIPT_BUFFER_SIZE = 4096;
/** Re-transcribe the full session buffer on this cadence (ms). */
const LIVE_TICK_MS = 1800;
/** Whisper hallucination artifacts on silent audio — dropped from output. */
const HALLUCINATION_PATTERN =
  /(\[BLANK_AUDIO\]|\(背景音乐\)|\(音乐\)|谢谢观看|字幕由|请订阅|…|\.{3,}|。{3,})\s*/g;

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
  source: ScriptProcessorNode;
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

  const clientRef = useRef<WhisperClient | null>(null);
  const micRef = useRef<MicSession | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const chunkSamplesRef = useRef(0);
  const listeningRef = useRef(false);
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const committedRef = useRef("");
  const lastTranscribedSamplesRef = useRef(0);

  const getClient = useCallback(() => {
    clientRef.current ??= new WhisperClient();
    return clientRef.current;
  }, []);

  /** Ensure the model is loading; resolves when the pipeline is ready. */
  const ensureModel = useCallback(() => {
    const client = getClient();
    const ready = client.load({
      onProgress: ({ fraction }) => setProgress(fraction),
      onReady: () => {
        setProgress(1);
        setLoading(false);
        onLoadingChange?.(false);
      },
      onError: (message) => {
        setLoading(false);
        onLoadingChange?.(false);
        setError(message);
      },
    });
    if (!client.isReady()) {
      setLoading(true);
      setProgress(0);
      onLoadingChange?.(true);
    }
    return ready;
  }, [getClient, onLoadingChange]);

  const teardownMic = useCallback(() => {
    const mic = micRef.current;
    micRef.current = null;
    if (!mic) return;
    mic.source.onaudioprocess = null;
    try {
      mic.source.disconnect();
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
  const runTranscription = useCallback(async (): Promise<string> => {
    const audio = concatChunks();
    if (!audio) return committedRef.current;
    const text = await getClient().transcribe(audio, lang);
    lastTranscribedSamplesRef.current = chunkSamplesRef.current;
    committedRef.current = cleanWhisperText(text);
    if (listeningRef.current) {
      onUpdate?.(committedRef.current, "");
    }
    return committedRef.current;
  }, [concatChunks, getClient, lang, onUpdate]);

  const finishSession = useCallback(
    async (reason: "stopped" | "error") => {
      if (!listeningRef.current) return;
      listeningRef.current = false;
      setListening(false);
      if (tickTimerRef.current) {
        clearInterval(tickTimerRef.current);
        tickTimerRef.current = null;
      }
      teardownMic();
      let committed = committedRef.current;
      if (chunkSamplesRef.current > lastTranscribedSamplesRef.current) {
        // Tail audio not yet transcribed — decode it before finishing.
        try {
          committed = await runTranscription();
        } catch {
          // Keep the last good transcript
        }
      }
      committedRef.current = "";
      chunksRef.current = [];
      chunkSamplesRef.current = 0;
      lastTranscribedSamplesRef.current = 0;
      onFinish?.(committed, reason);
    },
    [onFinish, runTranscription, teardownMic],
  );

  const start = useCallback(() => {
    if (listeningRef.current) return;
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
      .then((stream) => {
        if (!listeningRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        const AudioContextCtor =
          window.AudioContext ??
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        // 16k where honored (Chrome/Firefox); Safari falls back and we
        // downsample manually per chunk.
        const context = new AudioContextCtor({ sampleRate: TARGET_SAMPLE_RATE });
        const source = context.createMediaStreamSource(stream);
        const processor = context.createScriptProcessor(SCRIPT_BUFFER_SIZE, 1, 1);
        const mute = context.createGain();
        mute.gain.value = 0;
        source.connect(processor);
        processor.connect(mute);
        mute.connect(context.destination);
        processor.onaudioprocess = (event) => {
          if (!listeningRef.current) return;
          const input = event.inputBuffer.getChannelData(0);
          const rate = context.sampleRate;
          const downsampled =
            rate === TARGET_SAMPLE_RATE
              ? new Float32Array(input)
              : resampleLinear(input, rate, TARGET_SAMPLE_RATE);
          if (downsampled.length === 0) return;
          chunksRef.current.push(downsampled);
          chunkSamplesRef.current += downsampled.length;
        };
        micRef.current = { context, stream, source: processor, mute };
      })
      .catch(() => {
        setError("麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试");
        void finishSession("error");
      });

    if (tickTimerRef.current) clearInterval(tickTimerRef.current);
    tickTimerRef.current = setInterval(() => {
      if (!listeningRef.current) return;
      if (chunkSamplesRef.current === lastTranscribedSamplesRef.current) return;
      if (!getClient().isReady()) return;
      void runTranscription().catch(() => undefined);
    }, LIVE_TICK_MS);
  }, [ensureModel, finishSession, getClient, runTranscription]);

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
      listeningRef.current = false;
      if (tickTimerRef.current) clearInterval(tickTimerRef.current);
      teardownMic();
      // Keep the worker (and its cached model) alive across remounts;
      // only the audio session is per-mount.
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
