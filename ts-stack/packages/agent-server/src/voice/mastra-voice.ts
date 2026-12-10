import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { CompositeVoice, MastraVoice, type IMastraVoice } from "@mastra/core/voice";
import { OpenAIVoice, type OpenAIConfig } from "@mastra/voice-openai";
import { OpenAIRealtimeVoice } from "@mastra/voice-openai-realtime";
import type { CoreConfig } from "@matrix-agent/core-infra";
import type {
  ModelTier,
  VoiceSpeaker,
  VoiceStatus,
  VoiceSttResult,
} from "@matrix-agent/shared-types";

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

export interface RealtimeSessionOptions {
  instructions?: string;
  speaker?: string;
  language?: string;
  modelTier?: ModelTier;
  sampleRate?: number;
}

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

const DEFAULT_REALTIME_INSTRUCTIONS =
  "You are Matrix Agent in real-time voice mode. Keep answers concise, natural, and conversational, suitable for spoken audio playback. Avoid long markdown tables or raw code fences unless explicitly asked.";

/**
 * Reads any NodeJS.ReadableStream, Buffer, or Uint8Array into a single Buffer.
 */
export async function streamToBuffer(
  input: NodeJS.ReadableStream | Buffer | Uint8Array | string,
): Promise<Buffer> {
  if (typeof input === "string") return Buffer.from(input, "utf8");
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }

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

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

// =============================================================================
// 1. macOS Native `say` TTS Provider (zero-config local fallback on macOS)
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
// 2. MatrixVoiceEngine (CompositeVoice Facade over Official Mastra Providers)
// =============================================================================

export interface MatrixVoiceEngineDeps {
  config: CoreConfig;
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
  private readonly sttProvider?: OpenAIVoice;
  private readonly ttsProvider?: OpenAIVoice | MacOSSayTTSVoice;
  private readonly voice: CompositeVoice;
  private readonly sttEndpoint: string | null;
  private readonly ttsEndpoint: string | null;
  private readonly ttsProviderName: string;
  private readonly ttsContentType: string;
  private readonly realtimeUrl?: string;
  private readonly realtimeApiKey: string;
  private readonly realtimeEnabled: boolean;

  constructor(deps: MatrixVoiceEngineDeps) {
    this.config = deps.config;

    const openaiKey = deps.config.OPENAI_API_KEY?.trim() || "";
    const clientFetch = deps.fetchImpl ? { fetch: deps.fetchImpl } : {};

    const sttBaseUrl =
      deps.config.VOICE_STT_BASE_URL?.trim() || (openaiKey ? "https://api.openai.com/v1" : "");
    const sttApiKey = deps.config.VOICE_STT_API_KEY?.trim() || openaiKey || "local";

    const ttsBaseUrl =
      deps.config.VOICE_TTS_BASE_URL?.trim() || (openaiKey ? "https://api.openai.com/v1" : "");
    const ttsApiKey = deps.config.VOICE_TTS_API_KEY?.trim() || openaiKey || "local";

    this.sttEndpoint = sttBaseUrl ? normalizeBaseUrl(sttBaseUrl) : null;
    this.ttsEndpoint = ttsBaseUrl ? normalizeBaseUrl(ttsBaseUrl) : null;

    const listeningModelConfig: OpenAIConfig | undefined = this.sttEndpoint
      ? {
          name: deps.config.VOICE_STT_MODEL as OpenAIConfig["name"],
          apiKey: sttApiKey,
          options: {
            baseURL: this.sttEndpoint,
            timeout: deps.config.VOICE_TIMEOUT_MS,
            ...clientFetch,
          },
        }
      : undefined;

    const speechModelConfig: OpenAIConfig | undefined = this.ttsEndpoint
      ? {
          name: deps.config.VOICE_TTS_MODEL as OpenAIConfig["name"],
          apiKey: ttsApiKey,
          options: {
            baseURL: this.ttsEndpoint,
            timeout: deps.config.VOICE_TIMEOUT_MS,
            ...clientFetch,
          },
        }
      : undefined;

    if (listeningModelConfig && speechModelConfig) {
      // Single native @mastra/voice-openai provider covering both STT and TTS
      const sharedOpenAI = new OpenAIVoice({
        listeningModel: listeningModelConfig,
        speechModel: speechModelConfig,
        speaker: deps.config.VOICE_TTS_SPEAKER,
      });
      this.sttProvider = sharedOpenAI;
      this.ttsProvider = sharedOpenAI;
      this.ttsProviderName = "openai";
      this.ttsContentType = "audio/mpeg";
    } else {
      if (listeningModelConfig) {
        this.sttProvider = new OpenAIVoice({
          listeningModel: listeningModelConfig,
          speechModel: { apiKey: sttApiKey },
        });
      }

      if (speechModelConfig) {
        this.ttsProvider = new OpenAIVoice({
          speechModel: speechModelConfig,
          listeningModel: { apiKey: ttsApiKey },
          speaker: deps.config.VOICE_TTS_SPEAKER,
        });
        this.ttsProviderName = "openai";
        this.ttsContentType = "audio/mpeg";
      } else if (deps.config.VOICE_TTS_FALLBACK_MACOS_SAY && process.platform === "darwin") {
        this.ttsProviderName = "macos-say";
        this.ttsContentType = "audio/wav";
        const macSpeaker =
          deps.config.VOICE_TTS_SPEAKER === "alloy" ? "Tingting" : deps.config.VOICE_TTS_SPEAKER;
        this.ttsProvider = new MacOSSayTTSVoice(macSpeaker);
      } else {
        this.ttsProviderName = "none";
        this.ttsContentType = "audio/wav";
      }
    }

    this.realtimeUrl = deps.config.VOICE_REALTIME_URL?.trim() || undefined;
    this.realtimeApiKey =
      deps.config.VOICE_REALTIME_API_KEY?.trim() || openaiKey || "";
    this.realtimeEnabled = Boolean(this.realtimeApiKey || this.realtimeUrl);

    const defaultRealtime = this.createRealtimeSession();

    this.voice = new CompositeVoice({
      ...(this.sttProvider ? { input: this.sttProvider as unknown as IMastraVoice } : {}),
      ...(this.ttsProvider ? { output: this.ttsProvider as unknown as IMastraVoice } : {}),
      ...(defaultRealtime ? { realtime: defaultRealtime as unknown as IMastraVoice } : {}),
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
    if (this.ttsProvider instanceof MacOSSayTTSVoice) {
      return this.ttsProvider.getSpeakers();
    }
    const raw = await this.ttsProvider.getSpeakers();
    return raw.map((item) => ({
      voiceId: item.voiceId,
      name: capitalize(item.voiceId),
      language: "multi",
      provider: "openai",
    }));
  }

  async getStatus(): Promise<VoiceStatus> {
    const speakers = await this.getSpeakers();

    return {
      stt: {
        enabled: Boolean(this.sttProvider),
        provider: this.sttProvider ? "openai" : "none",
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
        enabled: this.realtimeEnabled,
        mode: "upstream-ws",
        provider: this.realtimeEnabled ? "openai-realtime" : "none",
        model: this.config.VOICE_REALTIME_MODEL,
        wsPath: `${this.config.MASTRA_API_PREFIX}/matrix/voice/realtime`,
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
    const stream =
      audio instanceof Readable
        ? audio
        : Readable.from(Buffer.isBuffer(audio) ? audio : await streamToBuffer(audio));

    const filetype = options?.filetype?.replace(/^\./, "") as
      | "mp3"
      | "mp4"
      | "mpeg"
      | "mpga"
      | "m4a"
      | "wav"
      | "webm"
      | undefined;

    const listenOptions: Record<string, unknown> = {
      ...(filetype ? { filetype } : {}),
      ...(options?.language ? { language: options.language } : {}),
      ...(options?.prompt ? { prompt: options.prompt } : {}),
    };

    const result = await this.voice.listen(stream, listenOptions);
    const text =
      typeof result === "string"
        ? result
        : result
          ? (await streamToBuffer(result as NodeJS.ReadableStream)).toString("utf8")
          : "";

    return {
      text: text.trim(),
      ...(options?.language ? { language: options.language } : {}),
      provider: "openai",
      model: this.config.VOICE_STT_MODEL,
      durationMs: Math.max(0, Date.now() - startMs),
    };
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
    const isMacOsSay = this.ttsProvider instanceof MacOSSayTTSVoice;
    const format: VoiceAudioFormat = isMacOsSay ? "wav" : (options?.format ?? "mp3");
    const contentType = FORMAT_MIME_MAP[format] ?? this.ttsContentType;
    const model =
      this.ttsProviderName === "macos-say" ? "macos-say" : this.config.VOICE_TTS_MODEL;

    const speakOptions = isMacOsSay
      ? {
          ...options,
          speaker,
          format,
        }
      : {
          speaker,
          responseFormat: format,
          ...(options?.speed !== undefined ? { speed: options.speed } : {}),
        };

    const stream = await this.voice.speak(text, speakOptions);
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
  }

  /**
   * Creates an isolated per-connection `@mastra/voice-openai-realtime`
   * `OpenAIRealtimeVoice` instance for a WebSocket client on
   * `{MASTRA_API_PREFIX}/matrix/voice/realtime`.
   *
   * Returns `null` when neither `OPENAI_API_KEY` / `VOICE_REALTIME_API_KEY`
   * nor `VOICE_REALTIME_URL` is configured.
   */
  createRealtimeSession(options?: RealtimeSessionOptions): OpenAIRealtimeVoice | null {
    if (!this.realtimeEnabled) {
      return null;
    }

    const voice = new OpenAIRealtimeVoice({
      ...(this.realtimeUrl ? { url: this.realtimeUrl } : {}),
      model: this.config.VOICE_REALTIME_MODEL,
      apiKey: this.realtimeApiKey || "local",
      speaker: (options?.speaker || this.getDefaultSpeaker()) as NonNullable<
        ConstructorParameters<typeof OpenAIRealtimeVoice>[0]
      >["speaker"],
      transcriber: this.config.VOICE_STT_MODEL as NonNullable<
        ConstructorParameters<typeof OpenAIRealtimeVoice>[0]
      >["transcriber"],
    });

    voice.addInstructions(options?.instructions?.trim() || DEFAULT_REALTIME_INSTRUCTIONS);
    return voice;
  }
}
