import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import {
  CompositeVoice,
  MastraVoice,
  type IMastraVoice,
  type VoiceEventMap,
  type VoiceEventType,
} from "@mastra/core/voice";
import { streamText } from "ai";
import type { CoreConfig, ModelRouter } from "@matrix-agent/core-infra";
import type {
  ModelTier,
  VoiceSpeaker,
  VoiceStatus,
  VoiceSttResult,
} from "@matrix-agent/shared-types";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export type VoiceAudioFormat = "mp3" | "wav" | "opus" | "pcm";

export interface VoiceSpeakOptions {
  speaker?: string;
  format?: VoiceAudioFormat;
  speed?: number;
  signal?: AbortSignal;
}

export interface VoiceListenOptions {
  filetype?: string;
  filename?: string;
  mimeType?: string;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
}

export interface RealtimeVoiceEventMap extends VoiceEventMap {
  speaking: {
    audio?: string;
    mimeType?: string;
  };
  turnComplete: {
    text: string;
  };
}

export interface RealtimeSessionOptions {
  instructions?: string;
  speaker?: string;
  language?: string;
  modelTier?: ModelTier;
  sampleRate?: number;
}

const OPENAI_DEFAULT_SPEAKERS: VoiceSpeaker[] = [
  { voiceId: "alloy", name: "Alloy", language: "multi", provider: "openai-compatible" },
  { voiceId: "ash", name: "Ash", language: "multi", provider: "openai-compatible" },
  { voiceId: "coral", name: "Coral", language: "multi", provider: "openai-compatible" },
  { voiceId: "echo", name: "Echo", language: "multi", provider: "openai-compatible" },
  { voiceId: "fable", name: "Fable", language: "multi", provider: "openai-compatible" },
  { voiceId: "onyx", name: "Onyx", language: "multi", provider: "openai-compatible" },
  { voiceId: "nova", name: "Nova", language: "multi", provider: "openai-compatible" },
  { voiceId: "sage", name: "Sage", language: "multi", provider: "openai-compatible" },
  { voiceId: "shimmer", name: "Shimmer", language: "multi", provider: "openai-compatible" },
];

const MACOS_DEFAULT_SPEAKERS: VoiceSpeaker[] = [
  { voiceId: "Tingting", name: "Tingting (中文)", language: "zh-CN", provider: "macos-say" },
  { voiceId: "Meijia", name: "Meijia (中文台湾)", language: "zh-TW", provider: "macos-say" },
  { voiceId: "Sinji", name: "Sinji (粤语)", language: "zh-HK", provider: "macos-say" },
  { voiceId: "Samantha", name: "Samantha (English)", language: "en-US", provider: "macos-say" },
  { voiceId: "Daniel", name: "Daniel (English UK)", language: "en-GB", provider: "macos-say" },
];

const FORMAT_MIME_MAP: Record<VoiceAudioFormat, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  opus: "audio/opus",
  pcm: "audio/pcm",
};

/**
 * Reads any NodeJS.ReadableStream, Buffer, or Uint8Array into a single Buffer.
 */
export async function streamToBuffer(
  input: NodeJS.ReadableStream | Buffer | Uint8Array | string,
): Promise<Buffer> {
  if (typeof input === "string") return Buffer.from(input, "utf8");
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);

  const chunks: Buffer[] = [];
  for await (const chunk of input as AsyncIterable<Buffer | Uint8Array | string>) {
    if (typeof chunk === "string") {
      chunks.push(Buffer.from(chunk, "utf8"));
    } else if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    } else {
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Wraps raw signed 16-bit little-endian mono PCM frames into a standard RIFF/WAV buffer.
 */
export function encodePcm16ToWav(pcm: Buffer | Int16Array, sampleRate = 16_000): Buffer {
  const pcmBytes =
    pcm instanceof Int16Array
      ? Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
      : pcm;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);

  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBytes.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBytes.length, 40);

  return Buffer.concat([header, pcmBytes]);
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function guessMimeFromExt(ext?: string): string {
  switch ((ext ?? "").toLowerCase().replace(/^\./, "")) {
    case "wav":
      return "audio/wav";
    case "mp3":
      return "audio/mpeg";
    case "ogg":
    case "opus":
      return "audio/ogg";
    case "m4a":
    case "mp4":
      return "audio/mp4";
    case "flac":
      return "audio/flac";
    case "webm":
    default:
      return "audio/webm";
  }
}

// =============================================================================
// 1. OpenAI-Compatible STT Provider (extends @mastra/core/voice MastraVoice)
// =============================================================================

export interface OpenAICompatibleSTTConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  fetchImpl?: typeof globalThis.fetch;
}

export class OpenAICompatibleSTTVoice extends MastraVoice<
  Record<string, unknown>,
  VoiceSpeakOptions,
  VoiceListenOptions
> {
  readonly baseUrl: string;
  private readonly apiKey: string;
  readonly modelName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(cfg: OpenAICompatibleSTTConfig) {
    super({
      name: "openai-compatible-stt",
      listeningModel: { name: cfg.model, apiKey: cfg.apiKey },
    });
    this.baseUrl = normalizeBaseUrl(cfg.baseUrl);
    this.apiKey = cfg.apiKey;
    this.modelName = cfg.model;
    this.timeoutMs = cfg.timeoutMs;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
  }

  override async speak(): Promise<NodeJS.ReadableStream | void> {
    throw new Error("OpenAICompatibleSTTVoice does not support TTS speak(); use CompositeVoice.");
  }

  override async listen(
    audioStream: NodeJS.ReadableStream | Buffer | Uint8Array,
    options?: VoiceListenOptions,
  ): Promise<string> {
    const buffer = await streamToBuffer(audioStream);
    if (buffer.length === 0) {
      return "";
    }

    const ext = options?.filetype?.replace(/^\./, "") || "webm";
    const filename = options?.filename || `audio.${ext}`;
    const mimeType = options?.mimeType || guessMimeFromExt(ext);

    const form = new FormData();
    const blob = new Blob([new Uint8Array(buffer)], { type: mimeType });
    form.append("file", blob, filename);
    form.append("model", this.modelName);
    if (options?.language) form.append("language", options.language);
    if (options?.prompt) form.append("prompt", options.prompt);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {};
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const res = await this.fetchImpl(`${this.baseUrl}/audio/transcriptions`, {
        method: "POST",
        headers,
        body: form,
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`STT request failed (${res.status}): ${errText.slice(0, 300)}`);
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        const json = (await res.json()) as { text?: string };
        return (json.text ?? "").trim();
      }
      return (await res.text()).trim();
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  override async getSpeakers(): Promise<Array<{ voiceId: string }>> {
    return [];
  }

  override async getListener(): Promise<{ enabled: boolean }> {
    return { enabled: true };
  }
}

// =============================================================================
// 2. OpenAI-Compatible TTS Provider (extends @mastra/core/voice MastraVoice)
// =============================================================================

export interface OpenAICompatibleTTSConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  speaker: string;
  timeoutMs: number;
  fetchImpl?: typeof globalThis.fetch;
}

export class OpenAICompatibleTTSVoice extends MastraVoice<
  Record<string, unknown>,
  VoiceSpeakOptions,
  VoiceListenOptions
> {
  readonly baseUrl: string;
  private readonly apiKey: string;
  readonly modelName: string;
  readonly defaultSpeaker: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(cfg: OpenAICompatibleTTSConfig) {
    super({
      name: "openai-compatible-tts",
      speechModel: { name: cfg.model, apiKey: cfg.apiKey },
      speaker: cfg.speaker,
    });
    this.baseUrl = normalizeBaseUrl(cfg.baseUrl);
    this.apiKey = cfg.apiKey;
    this.modelName = cfg.model;
    this.defaultSpeaker = cfg.speaker;
    this.timeoutMs = cfg.timeoutMs;
    this.fetchImpl = cfg.fetchImpl ?? globalThis.fetch;
  }

  override async speak(
    input: string | NodeJS.ReadableStream,
    options?: VoiceSpeakOptions,
  ): Promise<NodeJS.ReadableStream> {
    const text =
      typeof input === "string"
        ? input.trim()
        : (await streamToBuffer(input)).toString("utf8").trim();

    if (!text) {
      return Readable.from(Buffer.alloc(0));
    }

    const voice = options?.speaker?.trim() || this.defaultSpeaker;
    const responseFormat = options?.format ?? "mp3";
    const speed = options?.speed ?? 1.0;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onExternalAbort = () => controller.abort();
    options?.signal?.addEventListener("abort", onExternalAbort, { once: true });

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const res = await this.fetchImpl(`${this.baseUrl}/audio/speech`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: this.modelName,
          input: text,
          voice,
          response_format: responseFormat,
          speed,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => res.statusText);
        throw new Error(`TTS request failed (${res.status}): ${errText.slice(0, 300)}`);
      }

      const arrayBuffer = await res.arrayBuffer();
      return Readable.from(Buffer.from(arrayBuffer));
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  override async listen(): Promise<string> {
    throw new Error("OpenAICompatibleTTSVoice does not support STT listen(); use CompositeVoice.");
  }

  override async getSpeakers(): Promise<VoiceSpeaker[]> {
    return OPENAI_DEFAULT_SPEAKERS;
  }

  override async getListener(): Promise<{ enabled: boolean }> {
    return { enabled: false };
  }
}

// =============================================================================
// 3. macOS Native `say` TTS Provider (zero-config local fallback on macOS)
// =============================================================================

export class MacOSSayTTSVoice extends MastraVoice<
  Record<string, unknown>,
  VoiceSpeakOptions,
  VoiceListenOptions
> {
  readonly defaultSpeaker: string;

  constructor(defaultSpeaker = "Tingting") {
    super({
      name: "macos-say-tts",
      speechModel: { name: "macos-say" },
      speaker: defaultSpeaker,
    });
    this.defaultSpeaker = defaultSpeaker;
  }

  override async speak(
    input: string | NodeJS.ReadableStream,
    options?: VoiceSpeakOptions,
  ): Promise<NodeJS.ReadableStream> {
    if (process.platform !== "darwin") {
      throw new Error("macOS native `say` TTS is only available on macOS.");
    }

    const text =
      typeof input === "string"
        ? input.trim()
        : (await streamToBuffer(input)).toString("utf8").trim();

    if (!text) {
      return Readable.from(Buffer.alloc(0));
    }

    const requestedSpeaker = options?.speaker?.trim() || this.defaultSpeaker;
    // Allow only safe speaker name characters (letters, digits, spaces, parens, hyphens)
    const safeSpeaker = /^[a-zA-Z0-9 ()_-]{1,64}$/.test(requestedSpeaker)
      ? requestedSpeaker
      : this.defaultSpeaker;

    const rateWpm = options?.speed
      ? Math.round(Math.min(400, Math.max(80, 190 * options.speed)))
      : undefined;

    const workDir = mkdtempSync(join(tmpdir(), "matrix-voice-"));
    const outFile = join(workDir, "speech.wav");

    try {
      const args = [
        "/usr/bin/say",
        "-v",
        safeSpeaker,
        ...(rateWpm ? ["-r", String(rateWpm)] : []),
        "-o",
        outFile,
        "--data-format=LEI16@22050",
        "--",
        text,
      ];

      const proc = Bun.spawn(args, {
        stdout: "ignore",
        stderr: "pipe",
      });

      const onAbort = () => {
        try {
          proc.kill();
        } catch {
          // ignore
        }
      };
      options?.signal?.addEventListener("abort", onAbort, { once: true });

      const exitCode = await proc.exited;
      options?.signal?.removeEventListener("abort", onAbort);

      if (exitCode !== 0) {
        const stderr = await new Response(proc.stderr).text().catch(() => "");
        // Retry once without explicit -v if the requested voice isn't installed on this Mac
        if (safeSpeaker !== "") {
          const fallbackProc = Bun.spawn(
            [
              "/usr/bin/say",
              ...(rateWpm ? ["-r", String(rateWpm)] : []),
              "-o",
              outFile,
              "--data-format=LEI16@22050",
              "--",
              text,
            ],
            { stdout: "ignore", stderr: "pipe" },
          );
          const fbCode = await fallbackProc.exited;
          if (fbCode !== 0) {
            const fbErr = await new Response(fallbackProc.stderr).text().catch(() => stderr);
            throw new Error(`macOS say failed (${fbCode}): ${fbErr.trim() || "unknown error"}`);
          }
        } else {
          throw new Error(`macOS say failed (${exitCode}): ${stderr.trim() || "unknown error"}`);
        }
      }

      const wavBytes = readFileSync(outFile);
      return Readable.from(wavBytes);
    } finally {
      try {
        rmSync(workDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }

  override async listen(): Promise<string> {
    throw new Error("MacOSSayTTSVoice does not support STT listen().");
  }

  override async getSpeakers(): Promise<VoiceSpeaker[]> {
    return MACOS_DEFAULT_SPEAKERS;
  }

  override async getListener(): Promise<{ enabled: boolean }> {
    return { enabled: false };
  }
}

// =============================================================================
// 4. Realtime Voice Provider (Upstream WebSocket OR Local Cascaded Stream)
// =============================================================================

export interface RealtimeVoiceProviderDeps {
  config: CoreConfig;
  modelRouter?: ModelRouter;
  sttProvider?: IMastraVoice<VoiceSpeakOptions, VoiceListenOptions>;
  ttsProvider?: IMastraVoice<VoiceSpeakOptions, VoiceListenOptions>;
  ttsContentType: string;
}

const DEFAULT_REALTIME_INSTRUCTIONS =
  "You are Matrix Agent in real-time voice mode. Keep answers concise, natural, and conversational, suitable for spoken audio playback. Avoid long markdown tables or raw code fences unless explicitly asked.";

/**
 * Splits a streaming text buffer into speakable sentence chunks so TTS can start
 * speaking the first sentence while the LLM is still generating the rest.
 */
function drainSpeakableSentences(buffer: string): { sentences: string[]; remainder: string } {
  const sentences: string[] = [];
  const regex = /[^。！？.!?\n]+[。！？.!?\n]+/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(buffer)) !== null) {
    const sentence = match[0].trim();
    if (sentence.length >= 2) {
      sentences.push(sentence);
    }
    lastIndex = regex.lastIndex;
  }

  return {
    sentences,
    remainder: buffer.slice(lastIndex),
  };
}

export class RealtimeVoiceProvider extends MastraVoice<
  RealtimeSessionOptions,
  VoiceSpeakOptions,
  VoiceListenOptions,
  Record<string, never>,
  RealtimeVoiceEventMap
> {
  private readonly deps: RealtimeVoiceProviderDeps;
  private readonly emitter = new EventEmitter();
  private instructions = DEFAULT_REALTIME_INSTRUCTIONS;
  private activeSpeaker: string;
  private language?: string;
  private modelTier: ModelTier = "local";
  private sampleRate = 16_000;
  private connected = false;
  private pcmChunks: Buffer[] = [];
  private history: Array<{ role: "user" | "assistant"; content: string }> = [];
  private upstreamWs: WebSocket | null = null;
  private activeAbort: AbortController | null = null;

  readonly mode: "upstream-ws" | "cascaded";

  constructor(deps: RealtimeVoiceProviderDeps, options?: RealtimeSessionOptions) {
    const realtimeUrl = deps.config.VOICE_REALTIME_URL?.trim();
    const realtimeKey =
      deps.config.VOICE_REALTIME_API_KEY?.trim() || deps.config.OPENAI_API_KEY?.trim();

    super({
      name: realtimeUrl && realtimeKey ? "openai-realtime-ws" : "matrix-cascaded-realtime",
      speaker: options?.speaker || deps.config.VOICE_TTS_SPEAKER,
      realtimeConfig: {
        model: deps.config.VOICE_REALTIME_MODEL,
        apiKey: realtimeKey,
        options,
      },
    });

    this.deps = deps;
    this.mode = realtimeUrl && realtimeKey ? "upstream-ws" : "cascaded";
    this.activeSpeaker = options?.speaker || deps.config.VOICE_TTS_SPEAKER;
    if (options?.instructions) this.instructions = options.instructions;
    if (options?.language) this.language = options.language;
    if (options?.modelTier) this.modelTier = options.modelTier;
    if (options?.sampleRate) this.sampleRate = options.sampleRate;
  }

  override async speak(
    input: string | NodeJS.ReadableStream,
    options?: VoiceSpeakOptions,
  ): Promise<NodeJS.ReadableStream | void> {
    if (this.deps.ttsProvider) {
      return this.deps.ttsProvider.speak(input, options);
    }
    throw new Error("No TTS provider configured for realtime voice.");
  }

  override async listen(
    audioStream: NodeJS.ReadableStream | unknown,
    options?: VoiceListenOptions,
  ): Promise<string | NodeJS.ReadableStream | void> {
    if (this.deps.sttProvider) {
      return this.deps.sttProvider.listen(audioStream, options);
    }
    throw new Error("No STT provider configured for realtime voice.");
  }

  override updateConfig(options: Record<string, unknown>): void {
    if (typeof options.instructions === "string" && options.instructions.trim()) {
      this.instructions = options.instructions.trim();
    }
    if (typeof options.speaker === "string" && options.speaker.trim()) {
      this.activeSpeaker = options.speaker.trim();
    }
    if (typeof options.language === "string") {
      this.language = options.language.trim() || undefined;
    }
    if (
      options.modelTier === "local" ||
      options.modelTier === "cloud-fast" ||
      options.modelTier === "cloud-reasoning"
    ) {
      this.modelTier = options.modelTier;
    }
    if (typeof options.sampleRate === "number" && options.sampleRate > 0) {
      this.sampleRate = options.sampleRate;
    }

    if (this.upstreamWs && this.upstreamWs.readyState === WebSocket.OPEN) {
      this.upstreamWs.send(
        JSON.stringify({
          type: "session.update",
          session: {
            instructions: this.instructions,
            voice: this.activeSpeaker,
            input_audio_format: "pcm16",
            output_audio_format: "pcm16",
            input_audio_transcription: { model: this.deps.config.VOICE_STT_MODEL },
          },
        }),
      );
    }
  }

  override addInstructions(instructions?: string): void {
    if (instructions?.trim()) {
      this.instructions = instructions.trim();
    }
  }

  override async connect(): Promise<void> {
    if (this.connected) return;

    if (this.mode === "cascaded") {
      this.connected = true;
      return;
    }

    const baseUrl = this.deps.config.VOICE_REALTIME_URL!.trim();
    const apiKey =
      this.deps.config.VOICE_REALTIME_API_KEY?.trim() || this.deps.config.OPENAI_API_KEY!.trim();
    const model = this.deps.config.VOICE_REALTIME_MODEL;
    const url = baseUrl.includes("?")
      ? baseUrl
      : `${baseUrl}?model=${encodeURIComponent(model)}`;

    await new Promise<void>((resolve, reject) => {
      // Bun's WebSocket accepts custom headers as a second argument.
      const ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "OpenAI-Beta": "realtime=v1",
        },
      } as unknown as string[]);

      this.upstreamWs = ws;

      const onOpen = () => {
        this.connected = true;
        this.updateConfig({});
        resolve();
      };

      const onError = (event: Event) => {
        const message =
          event instanceof ErrorEvent ? event.message : "Upstream realtime WebSocket error";
        if (!this.connected) {
          reject(new Error(message));
        } else {
          this.emitter.emit("error", { message, code: "UPSTREAM_WS_ERROR" });
        }
      };

      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError);
      ws.addEventListener("message", (event) => {
        this.handleUpstreamMessage(String(event.data));
      });
      ws.addEventListener("close", () => {
        this.connected = false;
        this.upstreamWs = null;
      });
    });
  }

  private handleUpstreamMessage(raw: string): void {
    try {
      const msg = JSON.parse(raw) as Record<string, unknown>;
      const type = String(msg.type ?? "");

      if (type === "response.audio.delta" && typeof msg.delta === "string") {
        this.emitter.emit("speaking", {
          audio: msg.delta,
          mimeType: "audio/pcm;rate=24000",
        });
        const pcmBuf = Buffer.from(msg.delta, "base64");
        this.emitter.emit("speaker", Readable.from(pcmBuf));
      } else if (
        (type === "response.audio_transcript.delta" || type === "response.text.delta") &&
        typeof msg.delta === "string"
      ) {
        this.emitter.emit("writing", { text: msg.delta, role: "assistant" });
      } else if (
        type === "conversation.item.input_audio_transcription.completed" &&
        typeof msg.transcript === "string"
      ) {
        this.emitter.emit("writing", { text: msg.transcript, role: "user" });
      } else if (type === "response.done") {
        this.emitter.emit("turnComplete", { text: "" });
      } else if (type === "error") {
        const errObj = msg.error as { message?: string; code?: string } | undefined;
        this.emitter.emit("error", {
          message: errObj?.message || "Upstream realtime error",
          code: errObj?.code,
        });
      }
    } catch {
      // ignore malformed upstream frames
    }
  }

  override async send(audioData: NodeJS.ReadableStream | Int16Array | Buffer): Promise<void> {
    if (!this.connected) {
      await this.connect();
    }

    const bytes =
      audioData instanceof Int16Array
        ? Buffer.from(audioData.buffer, audioData.byteOffset, audioData.byteLength)
        : Buffer.isBuffer(audioData)
          ? audioData
          : await streamToBuffer(audioData);

    if (bytes.length === 0) return;

    if (this.mode === "upstream-ws" && this.upstreamWs?.readyState === WebSocket.OPEN) {
      this.upstreamWs.send(
        JSON.stringify({
          type: "input_audio_buffer.append",
          audio: bytes.toString("base64"),
        }),
      );
      return;
    }

    this.pcmChunks.push(bytes);
  }

  /**
   * Cancels any in-flight generation / speech synthesis (barge-in).
   */
  cancel(): void {
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
    if (this.mode === "upstream-ws" && this.upstreamWs?.readyState === WebSocket.OPEN) {
      this.upstreamWs.send(JSON.stringify({ type: "response.cancel" }));
    }
  }

  /**
   * Sends a text turn directly into the realtime voice stream and streams back
   * both assistant transcript deltas and synthesized audio chunks.
   */
  async sendText(text: string): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (!this.connected) {
      await this.connect();
    }

    if (this.mode === "upstream-ws" && this.upstreamWs?.readyState === WebSocket.OPEN) {
      this.emitter.emit("writing", { text: trimmed, role: "user" });
      this.upstreamWs.send(
        JSON.stringify({
          type: "conversation.item.create",
          item: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: trimmed }],
          },
        }),
      );
      this.upstreamWs.send(JSON.stringify({ type: "response.create" }));
      return;
    }

    await this.runCascadedTurn(trimmed);
  }

  override async answer(): Promise<void> {
    if (!this.connected) {
      await this.connect();
    }

    if (this.mode === "upstream-ws" && this.upstreamWs?.readyState === WebSocket.OPEN) {
      this.upstreamWs.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
      this.upstreamWs.send(JSON.stringify({ type: "response.create" }));
      return;
    }

    const audioBuffer = Buffer.concat(this.pcmChunks);
    this.pcmChunks = [];

    if (audioBuffer.length === 0) {
      this.emitter.emit("error", {
        code: "EMPTY_AUDIO_BUFFER",
        message: "No audio frames received before commit.",
      });
      return;
    }

    if (!this.deps.sttProvider) {
      this.emitter.emit("error", {
        code: "STT_NOT_CONFIGURED",
        message:
          "Server-side STT is not configured (set VOICE_STT_BASE_URL or OPENAI_API_KEY). You can still send text or use browser Whisper STT.",
      });
      return;
    }

    try {
      const wav = encodePcm16ToWav(audioBuffer, this.sampleRate);
      const transcribed = await this.deps.sttProvider.listen(Readable.from(wav), {
        filetype: "wav",
        filename: "realtime-turn.wav",
        mimeType: "audio/wav",
        language: this.language,
      });

      const userText =
        typeof transcribed === "string"
          ? transcribed.trim()
          : transcribed
            ? (await streamToBuffer(transcribed as NodeJS.ReadableStream)).toString("utf8").trim()
            : "";

      if (!userText) {
        this.emitter.emit("turnComplete", { text: "" });
        return;
      }

      await this.runCascadedTurn(userText);
    } catch (err) {
      this.emitter.emit("error", {
        code: "REALTIME_STT_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async runCascadedTurn(userText: string): Promise<void> {
    this.cancel();
    const abort = new AbortController();
    this.activeAbort = abort;

    this.emitter.emit("writing", { text: userText, role: "user" });
    this.history.push({ role: "user", content: userText });

    let fullAssistantText = "";

    try {
      if (!this.deps.modelRouter) {
        throw new Error("ModelRouter is unavailable for cascaded realtime voice.");
      }

      const resolved = this.deps.modelRouter.resolve(this.modelTier, "chat");
      const result = streamText({
        model: resolved.model,
        system: this.instructions,
        messages: this.history.slice(-12),
        abortSignal: abort.signal,
      });

      let sentenceBuffer = "";
      // Serialize TTS synthesis so audio chunks arrive in strict sentence order.
      let ttsQueue: Promise<void> = Promise.resolve();

      const enqueueTts = (sentence: string) => {
        if (!this.deps.ttsProvider || !sentence.trim()) return;
        ttsQueue = ttsQueue.then(async () => {
          if (abort.signal.aborted) return;
          const stream = await this.deps.ttsProvider!.speak(sentence, {
            speaker: this.activeSpeaker,
            signal: abort.signal,
          });
          if (!stream || abort.signal.aborted) return;
          const audioBytes = await streamToBuffer(stream);
          if (audioBytes.length === 0 || abort.signal.aborted) return;
          this.emitter.emit("speaking", {
            audio: audioBytes.toString("base64"),
            mimeType: this.deps.ttsContentType,
          });
          this.emitter.emit("speaker", Readable.from(audioBytes));
        });
      };

      for await (const delta of result.textStream) {
        if (abort.signal.aborted) break;
        if (!delta) continue;
        fullAssistantText += delta;
        sentenceBuffer += delta;
        this.emitter.emit("writing", { text: delta, role: "assistant" });

        const { sentences, remainder } = drainSpeakableSentences(sentenceBuffer);
        sentenceBuffer = remainder;
        for (const s of sentences) {
          enqueueTts(s);
        }
      }

      if (!abort.signal.aborted && sentenceBuffer.trim()) {
        enqueueTts(sentenceBuffer.trim());
      }

      await ttsQueue;

      if (fullAssistantText.trim()) {
        this.history.push({ role: "assistant", content: fullAssistantText.trim() });
      }
      this.emitter.emit("turnComplete", { text: fullAssistantText.trim() });
    } catch (err) {
      if (!abort.signal.aborted) {
        this.emitter.emit("error", {
          code: "REALTIME_TURN_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
    }
  }

  override close(): void {
    this.cancel();
    this.pcmChunks = [];
    this.connected = false;
    if (this.upstreamWs) {
      try {
        this.upstreamWs.close();
      } catch {
        // ignore
      }
      this.upstreamWs = null;
    }
    this.emitter.removeAllListeners();
  }

  override on<E extends VoiceEventType>(
    event: E,
    callback: (data: E extends keyof RealtimeVoiceEventMap ? RealtimeVoiceEventMap[E] : unknown) => void,
  ): void {
    this.emitter.on(event, callback as (...args: unknown[]) => void);
  }

  override off<E extends VoiceEventType>(
    event: E,
    callback: (data: E extends keyof RealtimeVoiceEventMap ? RealtimeVoiceEventMap[E] : unknown) => void,
  ): void {
    this.emitter.off(event, callback as (...args: unknown[]) => void);
  }
}

// =============================================================================
// 5. MatrixVoiceEngine (CompositeVoice Facade for Agent Server)
// =============================================================================

export interface MatrixVoiceEngineDeps {
  config: CoreConfig;
  modelRouter?: ModelRouter;
  telemetry?: MatrixTelemetry;
  fetchImpl?: typeof globalThis.fetch;
}

export interface SynthesizeSpeechResult {
  stream: NodeJS.ReadableStream;
  contentType: string;
  speaker: string;
  provider: string;
  model: string;
}

export class MatrixVoiceEngine {
  private readonly config: CoreConfig;
  private readonly modelRouter?: ModelRouter;
  private readonly telemetry?: MatrixTelemetry;
  private readonly sttProvider?: OpenAICompatibleSTTVoice;
  private readonly ttsProvider?: OpenAICompatibleTTSVoice | MacOSSayTTSVoice;
  private readonly voice: CompositeVoice;
  private readonly sttEndpoint: string | null;
  private readonly ttsEndpoint: string | null;
  private readonly ttsProviderName: string;
  private readonly ttsContentType: string;

  constructor(deps: MatrixVoiceEngineDeps) {
    this.config = deps.config;
    this.modelRouter = deps.modelRouter;
    this.telemetry = deps.telemetry;

    const openaiKey = deps.config.OPENAI_API_KEY?.trim() || "";

    // Resolve STT provider (explicit VOICE_STT_BASE_URL or OPENAI_API_KEY -> OpenAI)
    const sttBaseUrl =
      deps.config.VOICE_STT_BASE_URL?.trim() || (openaiKey ? "https://api.openai.com/v1" : "");
    const sttApiKey = deps.config.VOICE_STT_API_KEY?.trim() || openaiKey || "local";

    if (sttBaseUrl) {
      this.sttEndpoint = normalizeBaseUrl(sttBaseUrl);
      this.sttProvider = new OpenAICompatibleSTTVoice({
        baseUrl: this.sttEndpoint,
        apiKey: sttApiKey,
        model: deps.config.VOICE_STT_MODEL,
        timeoutMs: deps.config.VOICE_TIMEOUT_MS,
        fetchImpl: deps.fetchImpl,
      });
    } else {
      this.sttEndpoint = null;
    }

    // Resolve TTS provider: OpenAI-compatible HTTP endpoint -> macOS native `say` fallback
    const ttsBaseUrl =
      deps.config.VOICE_TTS_BASE_URL?.trim() || (openaiKey ? "https://api.openai.com/v1" : "");
    const ttsApiKey = deps.config.VOICE_TTS_API_KEY?.trim() || openaiKey || "local";

    if (ttsBaseUrl) {
      this.ttsEndpoint = normalizeBaseUrl(ttsBaseUrl);
      this.ttsProviderName = "openai-compatible";
      this.ttsContentType = "audio/mpeg";
      this.ttsProvider = new OpenAICompatibleTTSVoice({
        baseUrl: this.ttsEndpoint,
        apiKey: ttsApiKey,
        model: deps.config.VOICE_TTS_MODEL,
        speaker: deps.config.VOICE_TTS_SPEAKER,
        timeoutMs: deps.config.VOICE_TIMEOUT_MS,
        fetchImpl: deps.fetchImpl,
      });
    } else if (deps.config.VOICE_TTS_FALLBACK_MACOS_SAY && process.platform === "darwin") {
      this.ttsEndpoint = null;
      this.ttsProviderName = "macos-say";
      this.ttsContentType = "audio/wav";
      const macSpeaker =
        deps.config.VOICE_TTS_SPEAKER === "alloy" ? "Tingting" : deps.config.VOICE_TTS_SPEAKER;
      this.ttsProvider = new MacOSSayTTSVoice(macSpeaker);
    } else {
      this.ttsEndpoint = null;
      this.ttsProviderName = "none";
      this.ttsContentType = "audio/wav";
    }

    const defaultRealtime = this.createRealtimeSession();

    this.voice = new CompositeVoice({
      ...(this.sttProvider ? { input: this.sttProvider } : {}),
      ...(this.ttsProvider ? { output: this.ttsProvider } : {}),
      realtime: defaultRealtime,
    });
  }

  /**
   * Returns the Mastra `CompositeVoice` instance to bind onto `new Agent({ voice })`.
   */
  getVoice(): CompositeVoice {
    return this.voice;
  }

  getDefaultSpeaker(): string {
    if (this.ttsProvider instanceof MacOSSayTTSVoice) {
      return this.ttsProvider.defaultSpeaker;
    }
    return this.config.VOICE_TTS_SPEAKER;
  }

  async getSpeakers(): Promise<VoiceSpeaker[]> {
    if (!this.ttsProvider) return [];
    return this.ttsProvider.getSpeakers();
  }

  async getStatus(): Promise<VoiceStatus> {
    const speakers = await this.getSpeakers();
    const hasUpstreamRealtime = Boolean(
      this.config.VOICE_REALTIME_URL?.trim() &&
        (this.config.VOICE_REALTIME_API_KEY?.trim() || this.config.OPENAI_API_KEY?.trim()),
    );

    return {
      stt: {
        enabled: Boolean(this.sttProvider),
        provider: this.sttProvider ? "openai-compatible" : "none",
        model: this.config.VOICE_STT_MODEL,
        endpoint: this.sttEndpoint,
      },
      tts: {
        enabled: Boolean(this.ttsProvider),
        provider: this.ttsProviderName,
        model:
          this.ttsProviderName === "macos-say" ? "macos-say" : this.config.VOICE_TTS_MODEL,
        endpoint: this.ttsEndpoint,
      },
      realtime: {
        enabled: hasUpstreamRealtime || Boolean(this.modelRouter),
        mode: hasUpstreamRealtime ? "upstream-ws" : "cascaded",
        provider: hasUpstreamRealtime ? "openai-realtime-ws" : "mastra-cascaded",
        model: hasUpstreamRealtime
          ? this.config.VOICE_REALTIME_MODEL
          : this.config.MLX_DEFAULT_MODEL,
        wsPath: "/api/v1/voice/realtime",
      },
      defaultSpeaker: this.getDefaultSpeaker(),
      speakers,
    };
  }

  async transcribe(
    audio: Buffer | Uint8Array | NodeJS.ReadableStream,
    options?: VoiceListenOptions,
  ): Promise<VoiceSttResult> {
    if (!this.sttProvider) {
      throw new Error(
        "Voice STT provider is not configured. Set VOICE_STT_BASE_URL (local Whisper/MLX server) or OPENAI_API_KEY.",
      );
    }

    const startMs = Date.now();
    const run = async (): Promise<VoiceSttResult> => {
      const stream =
        audio instanceof Readable
          ? audio
          : Readable.from(Buffer.isBuffer(audio) ? audio : await streamToBuffer(audio));
      const result = await this.voice.listen(stream, options);
      const text =
        typeof result === "string"
          ? result
          : result
            ? (await streamToBuffer(result as NodeJS.ReadableStream)).toString("utf8")
            : "";

      return {
        text: text.trim(),
        ...(options?.language ? { language: options.language } : {}),
        provider: "openai-compatible",
        model: this.config.VOICE_STT_MODEL,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    };

    if (!this.telemetry) return run();
    return this.telemetry.withSpan(
      "mastra.voice.stt",
      {
        provider: "openai-compatible",
        model: this.config.VOICE_STT_MODEL,
        language: options?.language ?? "auto",
      },
      () => run(),
    );
  }

  async synthesize(
    text: string,
    options?: VoiceSpeakOptions,
  ): Promise<SynthesizeSpeechResult> {
    if (!this.ttsProvider) {
      throw new Error(
        "Voice TTS provider is not configured. Set VOICE_TTS_BASE_URL, OPENAI_API_KEY, or enable VOICE_TTS_FALLBACK_MACOS_SAY on macOS.",
      );
    }

    const speaker = options?.speaker?.trim() || this.getDefaultSpeaker();
    const format: VoiceAudioFormat =
      this.ttsProvider instanceof MacOSSayTTSVoice ? "wav" : (options?.format ?? "mp3");
    const contentType = FORMAT_MIME_MAP[format] ?? this.ttsContentType;
    const model =
      this.ttsProviderName === "macos-say" ? "macos-say" : this.config.VOICE_TTS_MODEL;

    const run = async (): Promise<SynthesizeSpeechResult> => {
      const stream = await this.voice.speak(text, {
        ...options,
        speaker,
        format,
      });
      if (!stream) {
        throw new Error("TTS provider did not return an audio stream.");
      }
      return {
        stream,
        contentType,
        speaker,
        provider: this.ttsProviderName,
        model,
      };
    };

    if (!this.telemetry) return run();
    return this.telemetry.withSpan(
      "mastra.voice.tts",
      {
        provider: this.ttsProviderName,
        model,
        speaker,
        textLength: text.length,
      },
      () => run(),
    );
  }

  /**
   * Creates an isolated per-connection RealtimeVoiceProvider instance for a
   * WebSocket client on `/api/v1/voice/realtime`.
   */
  createRealtimeSession(options?: RealtimeSessionOptions): RealtimeVoiceProvider {
    return new RealtimeVoiceProvider(
      {
        config: this.config,
        modelRouter: this.modelRouter,
        sttProvider: this.sttProvider,
        ttsProvider: this.ttsProvider,
        ttsContentType: this.ttsContentType,
      },
      {
        speaker: this.getDefaultSpeaker(),
        ...options,
      },
    );
  }
}
