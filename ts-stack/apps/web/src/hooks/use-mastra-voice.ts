"use client";

import type { OmniClient } from "@matrix-agent/client-sdk";
import { useCallback, useEffect, useRef, useState } from "react";
import { createAudioCaptureNode } from "../lib/audio-capture-worklet.ts";

// =============================================================================
// 1. TTS Read-Aloud Hook (`POST /api/mastra/agents/matrixChat/voice/speak`)
// =============================================================================

export interface UseMastraTtsResult {
  speakingId: string | null;
  loadingId: string | null;
  error: string | null;
  speak: (id: string, text: string, options?: { speaker?: string; speed?: number }) => Promise<void>;
  stop: () => void;
}

export function useMastraTts(client: OmniClient): UseMastraTtsResult {
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement | null>(null);
  const urlRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const stop = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = "";
      audioRef.current = null;
    }
    if (urlRef.current) {
      URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
    }
    setLoadingId(null);
    setSpeakingId(null);
  }, []);

  useEffect(() => stop, [stop]);

  const speak = useCallback(
    async (id: string, text: string, options?: { speaker?: string; speed?: number }) => {
      // Toggle off if clicking the currently speaking / loading message
      if (speakingId === id || loadingId === id) {
        stop();
        return;
      }

      stop();
      const trimmed = text.trim();
      if (!trimmed) return;

      setError(null);
      setLoadingId(id);
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const { blob } = await client.synthesizeSpeech(
          {
            text: trimmed.slice(0, 12000),
            ...(options?.speaker ? { speaker: options.speaker } : {}),
            ...(options?.speed ? { speed: options.speed } : {}),
          },
          controller.signal,
        );

        if (controller.signal.aborted) return;

        const objectUrl = URL.createObjectURL(blob);
        urlRef.current = objectUrl;
        const audio = new Audio(objectUrl);
        audioRef.current = audio;

        audio.onended = () => {
          stop();
        };
        audio.onerror = () => {
          setError("音频播放失败");
          stop();
        };

        setLoadingId(null);
        setSpeakingId(id);
        await audio.play();
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "语音合成失败");
          stop();
        }
      }
    },
    [client, loadingId, speakingId, stop],
  );

  return { speakingId, loadingId, error, speak, stop };
}

// =============================================================================
// 2. Realtime Voice Stream Hook (`WS /api/mastra/matrix/voice/realtime`)
// =============================================================================

export interface RealtimeTranscriptItem {
  id: string;
  role: "user" | "assistant";
  text: string;
}

export type RealtimeConnectionStatus = "disconnected" | "connecting" | "connected" | "error";

export interface UseMastraRealtimeVoiceOptions {
  speaker?: string;
  language?: string;
  modelTier?: "local" | "cloud-fast" | "cloud-reasoning";
}

export interface UseMastraRealtimeVoiceResult {
  status: RealtimeConnectionStatus;
  mode: "upstream-ws" | "cascaded" | null;
  sttEnabled: boolean;
  ttsEnabled: boolean;
  recording: boolean;
  speaking: boolean;
  error: string | null;
  transcript: RealtimeTranscriptItem[];
  connect: () => void;
  disconnect: () => void;
  startTalking: () => Promise<void>;
  stopTalkingAndCommit: () => void;
  sendText: (text: string) => void;
  cancelResponse: () => void;
  clearTranscript: () => void;
}

function downsampleToPcm16(input: Float32Array, inputRate: number, targetRate: number): Int16Array {
  if (inputRate === targetRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i] ?? 0));
      out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
  }

  const ratio = inputRate / targetRate;
  const newLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Int16Array(newLength);
  for (let i = 0; i < newLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += input[j] ?? 0;
      count += 1;
    }
    const sample = count > 0 ? sum / count : 0;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return out;
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function useMastraRealtimeVoice(
  client: OmniClient,
  options: UseMastraRealtimeVoiceOptions = {},
): UseMastraRealtimeVoiceResult {
  const [status, setStatus] = useState<RealtimeConnectionStatus>("disconnected");
  const [mode, setMode] = useState<"upstream-ws" | "cascaded" | null>(null);
  const [sttEnabled, setSttEnabled] = useState(false);
  const [ttsEnabled, setTtsEnabled] = useState(false);
  const [recording, setRecording] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<RealtimeTranscriptItem[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const micStreamRef = useRef<MediaStream | null>(null);
  const micCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<AudioWorkletNode | null>(null);
  const playCtxRef = useRef<AudioContext | null>(null);
  const playQueueRef = useRef<Array<{ bytes: Uint8Array; mimeType: string }>>([]);
  const isPlayingRef = useRef(false);
  const activeSourceRef = useRef<AudioBufferSourceNode | null>(null);

  const stopPlayback = useCallback(() => {
    playQueueRef.current = [];
    if (activeSourceRef.current) {
      try {
        activeSourceRef.current.stop();
      } catch {
        // ignore
      }
      activeSourceRef.current = null;
    }
    isPlayingRef.current = false;
    setSpeaking(false);
  }, []);

  const drainPlayQueue = useCallback(async () => {
    if (isPlayingRef.current) return;
    const next = playQueueRef.current.shift();
    if (!next) {
      setSpeaking(false);
      return;
    }

    isPlayingRef.current = true;
    setSpeaking(true);

    try {
      if (!playCtxRef.current || playCtxRef.current.state === "closed") {
        playCtxRef.current = new AudioContext();
      }
      const ctx = playCtxRef.current;
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      let audioBuffer: AudioBuffer;
      if (next.mimeType.startsWith("audio/pcm")) {
        const rateMatch = next.mimeType.match(/rate=(\d+)/);
        const sampleRate = rateMatch ? Number(rateMatch[1]) : 24_000;
        const pcm16 = new Int16Array(
          next.bytes.buffer,
          next.bytes.byteOffset,
          Math.floor(next.bytes.byteLength / 2),
        );
        audioBuffer = ctx.createBuffer(1, pcm16.length, sampleRate);
        const channel = audioBuffer.getChannelData(0);
        for (let i = 0; i < pcm16.length; i += 1) {
          channel[i] = (pcm16[i] ?? 0) / 0x8000;
        }
      } else {
        const copy = new Uint8Array(next.bytes.byteLength);
        copy.set(next.bytes);
        audioBuffer = await ctx.decodeAudioData(copy.buffer);
      }

      await new Promise<void>((resolve) => {
        const src = ctx.createBufferSource();
        src.buffer = audioBuffer;
        src.connect(ctx.destination);
        activeSourceRef.current = src;
        src.onended = () => {
          if (activeSourceRef.current === src) activeSourceRef.current = null;
          resolve();
        };
        src.start();
      });
    } catch {
      // skip malformed/undecodable chunk and continue queue
    } finally {
      isPlayingRef.current = false;
      if (playQueueRef.current.length > 0) {
        void drainPlayQueue();
      } else {
        setSpeaking(false);
      }
    }
  }, []);

  const stopMic = useCallback(() => {
    if (processorRef.current) {
      processorRef.current.port.postMessage("stop");
      processorRef.current.port.onmessage = null;
      processorRef.current.disconnect();
      processorRef.current = null;
    }
    if (micCtxRef.current) {
      void micCtxRef.current.close().catch(() => {});
      micCtxRef.current = null;
    }
    if (micStreamRef.current) {
      for (const track of micStreamRef.current.getTracks()) {
        track.stop();
      }
      micStreamRef.current = null;
    }
    setRecording(false);
  }, []);

  const disconnect = useCallback(() => {
    stopMic();
    stopPlayback();
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
    }
    setStatus("disconnected");
  }, [stopMic, stopPlayback]);

  useEffect(() => disconnect, [disconnect]);

  const connect = useCallback(() => {
    disconnect();
    setError(null);
    setStatus("connecting");

    const wsUrl = client.getVoiceRealtimeUrl({
      speaker: options.speaker,
      language: options.language,
      modelTier: options.modelTier,
      sampleRate: 16_000,
    });

    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    ws.onopen = () => {
      setStatus("connected");
    };

    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as Record<string, unknown>;
        const type = String(msg.type ?? "");

        if (type === "session.ready") {
          setMode(msg.mode === "upstream-ws" ? "upstream-ws" : "cascaded");
          setSttEnabled(Boolean(msg.sttEnabled));
          setTtsEnabled(Boolean(msg.ttsEnabled));
        } else if (type === "transcript.delta") {
          const role: "user" | "assistant" = msg.role === "user" ? "user" : "assistant";
          const delta = String(msg.text ?? "");
          if (!delta) return;
          setTranscript((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === role && role === "assistant") {
              return [
                ...prev.slice(0, -1),
                { ...last, text: last.text + delta },
              ];
            }
            return [
              ...prev,
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                role,
                text: delta,
              },
            ];
          });
        } else if (type === "audio.delta" && typeof msg.audio === "string") {
          const bytes = base64ToUint8Array(msg.audio);
          const mimeType = typeof msg.mimeType === "string" ? msg.mimeType : "audio/wav";
          playQueueRef.current.push({ bytes, mimeType });
          void drainPlayQueue();
        } else if (type === "error") {
          setError(String(msg.message ?? "实时语音流发生错误"));
        }
      } catch {
        // ignore invalid json
      }
    };

    ws.onerror = () => {
      setError("实时语音 WebSocket 连接失败");
      setStatus("error");
    };

    ws.onclose = () => {
      stopMic();
      if (wsRef.current === ws) {
        wsRef.current = null;
        setStatus((prev) => (prev === "error" ? prev : "disconnected"));
      }
    };
  }, [client, disconnect, drainPlayQueue, options.language, options.modelTier, options.speaker, stopMic]);

  const startTalking = useCallback(async () => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      setError("请先连接实时语音流");
      return;
    }

    stopPlayback();
    setError(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      micStreamRef.current = stream;

      const ctx = new AudioContext();
      micCtxRef.current = ctx;
      const source = ctx.createMediaStreamSource(stream);
      const processor = await createAudioCaptureNode(ctx, 4096);
      if (micCtxRef.current !== ctx) {
        processor.disconnect();
        return;
      }
      processorRef.current = processor;

      processor.port.onmessage = (event: MessageEvent) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const input = event.data as Float32Array;
        const pcm16 = downsampleToPcm16(input, ctx.sampleRate, 16_000);
        ws.send(pcm16.buffer);
      };

      source.connect(processor);
      processor.connect(ctx.destination);
      setRecording(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法访问麦克风");
      stopMic();
    }
  }, [stopMic, stopPlayback]);

  const stopTalkingAndCommit = useCallback(() => {
    stopMic();
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "audio.commit" }));
    }
  }, [stopMic]);

  const sendText = useCallback(
    (text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        setError("请先连接实时语音流");
        return;
      }
      stopPlayback();
      setError(null);
      ws.send(JSON.stringify({ type: "text.input", text: trimmed }));
    },
    [stopPlayback],
  );

  const cancelResponse = useCallback(() => {
    stopPlayback();
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "response.cancel" }));
    }
  }, [stopPlayback]);

  const clearTranscript = useCallback(() => {
    setTranscript([]);
  }, []);

  return {
    status,
    mode,
    sttEnabled,
    ttsEnabled,
    recording,
    speaking,
    error,
    transcript,
    connect,
    disconnect,
    startTalking,
    stopTalkingAndCommit,
    sendText,
    cancelResponse,
    clearTranscript,
  };
}
