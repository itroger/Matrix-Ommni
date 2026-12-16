import type { MastraClient } from "@mastra/client-js";
import type { VoiceStatus, VoiceTtsRequest } from "@matrix-agent/shared-types";
import { MATRIX_AGENT_ID, MATRIX_API, requestJson, type OmniHttpContext } from "./http.ts";

export async function getVoiceStatus(
  ctx: OmniHttpContext,
  signal?: AbortSignal,
): Promise<VoiceStatus> {
  return requestJson<VoiceStatus>(ctx, "getVoiceStatus", `${MATRIX_API}/voice/status`, {
    signal,
  });
}

/**
 * Native Mastra voice STT (`POST /api/mastra/agents/:agentId/voice/listen`).
 */
export async function transcribeAudio(
  mastraClient: MastraClient,
  audio: Blob | ArrayBuffer | Uint8Array,
  options?: {
    filename?: string;
    mimeType?: string;
    language?: string;
    prompt?: string;
  },
): Promise<{ text: string }> {
  const blob =
    audio instanceof Blob
      ? audio
      : new Blob(
          [(audio instanceof Uint8Array ? audio : new Uint8Array(audio)) as BlobPart],
          { type: options?.mimeType ?? "audio/wav" },
        );

  const voiceOptions: Record<string, string> = {};
  if (options?.language) voiceOptions.language = options.language;
  if (options?.prompt) voiceOptions.prompt = options.prompt;

  const result = await mastraClient
    .getAgent(MATRIX_AGENT_ID)
    .voice.listen(blob, voiceOptions);
  return result as { text: string };
}

/**
 * Native Mastra voice TTS (`POST /api/mastra/agents/:agentId/voice/speak`).
 */
export async function synthesizeSpeech(
  mastraClient: MastraClient,
  input: VoiceTtsRequest,
  signal?: AbortSignal,
): Promise<{ blob: Blob; contentType: string }> {
  const nativeOptions: Record<string, unknown> = {};
  if (input.speaker) nativeOptions.speaker = input.speaker;
  if (input.format) nativeOptions.encoding = input.format;
  if (input.speed) nativeOptions.speed = input.speed;

  const agent = mastraClient.getAgent(MATRIX_AGENT_ID);
  if (signal) {
    // client-js does not expose a per-call signal for `speak`; honor the
    // caller's cancellation by aborting before starting.
    signal.throwIfAborted();
  }
  const response = await agent.voice.speak(input.text, nativeOptions);
  const contentType = response.headers.get("content-type") ?? "audio/mpeg";
  const blob = await response.blob();
  return { blob, contentType };
}

/**
 * Builds the authenticated WebSocket URL for `/api/mastra/matrix/voice/realtime`.
 */
export function getVoiceRealtimeUrl(
  ctx: Pick<OmniHttpContext, "baseUrl" | "authToken">,
  params?: {
    sessionId?: string;
    speaker?: string;
    language?: string;
    modelTier?: "local" | "cloud-fast";
    sampleRate?: number;
  },
): string {
  const wsBase = ctx.baseUrl.replace(/^http/i, "ws").replace(/\/+$/, "");
  const url = new URL(`${wsBase}${MATRIX_API}/voice/realtime`);
  if (ctx.authToken) url.searchParams.set("token", ctx.authToken);
  if (params?.sessionId) url.searchParams.set("sessionId", params.sessionId);
  if (params?.speaker) url.searchParams.set("speaker", params.speaker);
  if (params?.language) url.searchParams.set("language", params.language);
  if (params?.modelTier) url.searchParams.set("modelTier", params.modelTier);
  if (params?.sampleRate) url.searchParams.set("sampleRate", String(params.sampleRate));
  return url.toString();
}
