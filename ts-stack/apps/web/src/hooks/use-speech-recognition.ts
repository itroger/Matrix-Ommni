import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Voice input via the browser-native Web Speech API
 * (`SpeechRecognition` / `webkitSpeechRecognition`).
 *
 * Click-to-toggle interaction: `toggle()` starts a session; the recognized
 * text is streamed back through `onUpdate(committed, interim)` while
 * listening, and `onFinish(committed, reason)` fires when the session ends
 * (user toggled off, or a fatal recognition error).
 *
 * The session auto-restarts on silent engine shutdowns (Chrome cuts the
 * stream after ~60s) until the user explicitly stops it.
 */

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike
  extends ArrayLike<SpeechRecognitionAlternativeLike> {
  isFinal: boolean;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  error: string;
  message?: string;
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  onstart: (() => void) | null;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function isRecognitionCtor(value: unknown): value is SpeechRecognitionCtor {
  return typeof value === "function";
}

const FATAL_ERRORS: Record<string, string> = {
  "not-allowed": "麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试",
  "service-not-allowed": "语音识别服务被拒绝，请检查浏览器麦克风权限",
  "audio-capture": "未找到可用的麦克风设备",
  network: "语音识别服务网络错误，请稍后重试",
};

/**
 * Chrome's zh-CN engine emits each result segment with leading/trailing
 * whitespace (and sometimes spaces between words), which concatenates into
 * "你 好 吗". Trim every segment and collapse any whitespace *between*
 * CJK characters, where spaces are never meaningful.
 */
const CJK_RANGE = "\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff";
const CJK_JUNCTION = new RegExp(`([${CJK_RANGE}])\\s+(?=[${CJK_RANGE}])`, "g");

export function cleanMandarinText(text: string): string {
  return text.replace(CJK_JUNCTION, "$1");
}

const cleanSegment = (transcript: string): string => cleanMandarinText(transcript.trim());

export interface UseSpeechRecognitionOptions {
  /** Recognition language, defaults to Simplified Chinese. */
  lang?: string;
  /**
   * Live transcript while a session is active.
   * `committed` accumulates finalized segments; `interim` is the
   * still-in-progress tail (may still be revised by the engine).
   */
  onUpdate?: (committed: string, interim: string) => void;
  /** Fired once when the session fully ends (user stop or fatal error). */
  onFinish?: (committed: string, reason: "stopped" | "error") => void;
}

export interface UseSpeechRecognitionResult {
  /** Whether the current browser exposes the Web Speech API. */
  supported: boolean;
  /** Whether a recognition session is (intent-wise) active. */
  listening: boolean;
  /** Last fatal error message (user-facing, zh-CN), or null. */
  error: string | null;
  start: () => void;
  stop: () => void;
  toggle: () => void;
}

export function useSpeechRecognition({
  lang = "zh-CN",
  onUpdate,
  onFinish,
}: UseSpeechRecognitionOptions = {}): UseSpeechRecognitionResult {
  const [supported, setSupported] = useState(false);
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const intentRef = useRef(false);
  const sessionActiveRef = useRef(false);
  const committedRef = useRef("");
  const restartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fatalMessageRef = useRef<string | null>(null);
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const onFinishRef = useRef(onFinish);
  onFinishRef.current = onFinish;

  // Feature detection runs once on the client (safe during SSR prerender).
  useEffect(() => {
    const ctor = getRecognitionCtor();
    setSupported(isRecognitionCtor(ctor));
  }, []);

  const finishSession = useCallback(
    (reason: "stopped" | "error") => {
      if (!sessionActiveRef.current) return;
      sessionActiveRef.current = false;
      intentRef.current = false;
      const committed = committedRef.current;
      committedRef.current = "";
      fatalMessageRef.current = null;
      setListening(false);
      try {
        recognitionRef.current?.stop();
      } catch {
        // Already stopped
      }
      onFinishRef.current?.(committed, reason);
    },
    [],
  );

  const start = useCallback(() => {
    const Ctor = getRecognitionCtor();
    if (!isRecognitionCtor(Ctor)) return;
    setError(null);
    fatalMessageRef.current = null;
    committedRef.current = "";
    intentRef.current = true;
    sessionActiveRef.current = true;
    setListening(true);

    const recognition = new Ctor();
    recognitionRef.current = recognition;
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (!result) continue;
        const transcript = cleanSegment(result[0]?.transcript ?? "");
        if (result.isFinal) committedRef.current += transcript;
        else interim += transcript;
      }
      onUpdateRef.current?.(committedRef.current, interim);
    };

    recognition.onerror = (event) => {
      const message = FATAL_ERRORS[event.error];
      if (message) {
        // Fatal: stop the auto-restart loop and surface the error.
        fatalMessageRef.current = message;
        intentRef.current = false;
        setError(message);
      }
      // "no-speech" / "aborted" are benign; the engine restarts via onend.
    };

    recognition.onend = () => {
      if (intentRef.current) {
        // Engine cut the stream (silence timeout, network hiccup...).
        // Restart to keep the session alive until the user toggles off.
        if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
        restartTimerRef.current = setTimeout(() => {
          restartTimerRef.current = null;
          if (!intentRef.current) return;
          try {
            recognition.start();
          } catch {
            finishSession("stopped");
          }
        }, 250);
        return;
      }
      finishSession(fatalMessageRef.current ? "error" : "stopped");
    };

    try {
      recognition.start();
    } catch {
      finishSession("error");
    }
  }, [lang, finishSession]);

  const stop = useCallback(() => {
    if (!sessionActiveRef.current) return;
    intentRef.current = false;
    try {
      recognitionRef.current?.stop();
    } catch {
      // Engine already ended; finalize immediately.
      finishSession("stopped");
    }
  }, [finishSession]);

  const toggle = useCallback(() => {
    if (intentRef.current) stop();
    else start();
  }, [start, stop]);

  // Abort any live session on unmount (React strict-mode remounts included).
  useEffect(() => {
    return () => {
      sessionActiveRef.current = false;
      intentRef.current = false;
      if (restartTimerRef.current) clearTimeout(restartTimerRef.current);
      try {
        recognitionRef.current?.abort();
      } catch {
        // Already dead
      }
    };
  }, []);

  return { supported, listening, error, start, stop, toggle };
}
