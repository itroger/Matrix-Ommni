import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type UseSpeechRecognitionOptions,
  type UseSpeechRecognitionResult,
  useSpeechRecognition,
} from "./use-speech-recognition.ts";
import {
  type UseWhisperRecognitionOptions,
  type UseWhisperRecognitionResult,
  useWhisperRecognition,
} from "./use-whisper-recognition.ts";

/**
 * Engine-picking voice input.
 *
 * - Chrome exposes the native Web Speech API (`SpeechRecognition`):
 *   use it — zero download, instant start. (Note: it is a *cloud*
 *   service under the hood.)
 * - Safari / Firefox don't: fall back to Whisper (Transformers.js)
 *   which runs fully on-device. First use downloads the model
 *   (~50–150MB) into Cache Storage; every later session is offline.
 *
 * Exposes a superset API: `engine` tells the UI which one is live,
 * `loading`/`progress` are only meaningful for the Whisper engine.
 */

export type VoiceEngine = "native" | "whisper" | "unsupported";

export interface UseVoiceInputOptions {
  /** BCP-47 recognition language, defaults to Simplified Chinese. */
  lang?: string;
  /**
   * Force the offline Whisper engine even where the native API exists
   * (e.g. privacy-sensitive deployments). Defaults to auto-detect.
   */
  forceOffline?: boolean;
  onUpdate?: (committed: string, interim: string) => void;
  onFinish?: (committed: string, reason: "stopped" | "error") => void;
}

export interface UseVoiceInputResult {
  engine: VoiceEngine;
  listening: boolean;
  /** Whisper model download/compile in progress. */
  loading: boolean;
  /** Whisper model download progress, 0..1. */
  progress: number;
  error: string | null;
  start: () => void;
  stop: () => void;
  toggle: () => void;
}

type SharedOptions = UseSpeechRecognitionOptions & UseWhisperRecognitionOptions;

export function useVoiceInput({
  lang = "zh-CN",
  forceOffline = false,
  onUpdate,
  onFinish,
}: UseVoiceInputOptions = {}): UseVoiceInputResult {
  const [nativeSupported, setNativeSupported] = useState<boolean | null>(null);

  // Feature detection once on the client (SSR-safe).
  useEffect(() => {
    const w = window as unknown as {
      SpeechRecognition?: unknown;
      webkitSpeechRecognition?: unknown;
    };
    setNativeSupported(
      typeof w.SpeechRecognition === "function" ||
        typeof w.webkitSpeechRecognition === "function",
    );
  }, []);

  const useNative = !forceOffline && (nativeSupported ?? false);
  const shared: SharedOptions = useMemo(
    () => ({ lang, onUpdate, onFinish }),
    [lang, onUpdate, onFinish],
  );

  const native: UseSpeechRecognitionResult = useSpeechRecognition(shared);
  const whisper: UseWhisperRecognitionResult = useWhisperRecognition(
    useNative ? {} : shared,
  );

  const active = useNative ? native : whisper;
  const engine: VoiceEngine = useNative
    ? "native"
    : nativeSupported === null
      ? "unsupported"
      : "whisper";

  const start = useCallback(() => active.start(), [active]);
  const stop = useCallback(() => active.stop(), [active]);
  const toggle = useCallback(() => active.toggle(), [active]);

  return {
    engine,
    listening: active.listening,
    loading: useNative ? false : whisper.loading,
    progress: useNative ? 0 : whisper.progress,
    error: active.error,
    start,
    stop,
    toggle,
  };
}
