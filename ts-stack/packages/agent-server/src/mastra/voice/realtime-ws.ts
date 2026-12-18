import type { OpenAIRealtimeVoice } from "@mastra/voice-openai-realtime";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { ServerWebSocket } from "bun";
import type { MatrixVoiceEngine } from "./mastra-voice.ts";

export interface VoiceRealtimeSocketData {
  sessionId?: string;
  speaker?: string;
  language?: string;
  modelTier?: ModelTier;
  sampleRate?: number;
  voiceSession?: OpenAIRealtimeVoice;
}

export type VoiceRealtimeClientMessage =
  | {
      type: "session.update";
      instructions?: string;
      speaker?: string;
      language?: string;
      modelTier?: ModelTier;
      sampleRate?: number;
    }
  | {
      type: "audio.append";
      audio: string; // base64 PCM16
    }
  | {
      type: "audio.commit";
    }
  | {
      type: "text.input";
      text: string;
    }
  | {
      type: "response.cancel";
    };

function safeSend(
  ws: ServerWebSocket<VoiceRealtimeSocketData>,
  payload: Record<string, unknown>,
): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // socket already closed
  }
}

function bufferToInt16Array(buf: Buffer): Int16Array {
  const sampleCount = Math.floor(buf.byteLength / 2);
  if (buf.byteOffset % 2 === 0) {
    return new Int16Array(buf.buffer, buf.byteOffset, sampleCount);
  }
  const aligned = buf.subarray(0, sampleCount * 2);
  const copy = new Uint8Array(aligned.byteLength);
  copy.set(aligned);
  return new Int16Array(copy.buffer, 0, sampleCount);
}

function extractRealtimeError(err: unknown): { code: string; message: string } {
  if (err instanceof Error) {
    return { code: "VOICE_REALTIME_ERROR", message: err.message };
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    const nested = record.error as { message?: string; code?: string } | undefined;
    if (nested && typeof nested === "object") {
      return {
        code: typeof nested.code === "string" ? nested.code : "VOICE_REALTIME_ERROR",
        message: typeof nested.message === "string" ? nested.message : "OpenAI Realtime error",
      };
    }
    if (typeof record.message === "string") {
      return {
        code: typeof record.code === "string" ? record.code : "VOICE_REALTIME_ERROR",
        message: record.message,
      };
    }
  }
  return { code: "VOICE_REALTIME_ERROR", message: String(err) };
}

/**
 * Creates Bun `WebSocketHandler` callbacks bound to `MatrixVoiceEngine` and
 * `@mastra/voice-openai-realtime` (`OpenAIRealtimeVoice`) for bidirectional
 * realtime voice streaming over `{MASTRA_API_PREFIX}/matrix/voice/realtime`.
 */
export function createVoiceRealtimeWebSocketHandler(voiceEngine: MatrixVoiceEngine) {
  return {
    async open(ws: ServerWebSocket<VoiceRealtimeSocketData>) {
      const voiceSession = voiceEngine.createRealtimeSession({
        speaker: ws.data.speaker,
        language: ws.data.language,
        modelTier: ws.data.modelTier,
        sampleRate: ws.data.sampleRate,
      });

      if (!voiceSession) {
        safeSend(ws, {
          type: "error",
          code: "VOICE_REALTIME_NOT_CONFIGURED",
          message:
            "OpenAI Realtime Voice is not configured. Set OPENAI_API_KEY (or VOICE_REALTIME_URL + VOICE_REALTIME_API_KEY).",
        });
        ws.close(1011, "Voice realtime not configured");
        return;
      }

      ws.data.voiceSession = voiceSession;

      voiceSession.on("writing", (payload: { text?: string; role?: "user" | "assistant" }) => {
        if (!payload?.text) return;
        safeSend(ws, {
          type: "transcript.delta",
          role: payload.role === "user" ? "user" : "assistant",
          text: payload.text,
        });
      });

      voiceSession.on("speaking", (payload: { audio?: Buffer | string }) => {
        if (!payload?.audio) return;
        const base64Audio = Buffer.isBuffer(payload.audio)
          ? payload.audio.toString("base64")
          : String(payload.audio);
        if (!base64Audio) return;
        safeSend(ws, {
          type: "audio.delta",
          audio: base64Audio,
          mimeType: "audio/pcm;rate=24000",
        });
      });

      voiceSession.on("response.done", () => {
        safeSend(ws, {
          type: "turn.complete",
          text: "",
        });
      });

      voiceSession.on("error", (err: unknown) => {
        const { code, message } = extractRealtimeError(err);
        safeSend(ws, {
          type: "error",
          code,
          message,
        });
      });

      try {
        await voiceSession.connect();
        const status = await voiceEngine.getStatus();
        safeSend(ws, {
          type: "session.ready",
          mode: "upstream-ws",
          sttProvider: status.realtime.provider,
          sttEnabled: true,
          ttsProvider: status.realtime.provider,
          ttsEnabled: true,
          speaker: ws.data.speaker || status.defaultSpeaker,
        });
      } catch (err) {
        safeSend(ws, {
          type: "error",
          code: "VOICE_CONNECT_FAILED",
          message: err instanceof Error ? err.message : String(err),
        });
        ws.close(1011, "Voice connect failed");
      }
    },

    async message(ws: ServerWebSocket<VoiceRealtimeSocketData>, raw: string | Buffer) {
      const voiceSession = ws.data.voiceSession;
      if (!voiceSession) return;

      // Binary frames carry raw PCM16 mono audio chunks directly from client mic
      if (typeof raw !== "string") {
        const bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (bytes.byteLength >= 2) {
          await voiceSession.send(bufferToInt16Array(bytes));
        }
        return;
      }

      let msg: VoiceRealtimeClientMessage;
      try {
        msg = JSON.parse(raw) as VoiceRealtimeClientMessage;
      } catch {
        safeSend(ws, {
          type: "error",
          code: "INVALID_JSON",
          message: "Realtime voice message must be valid JSON or binary PCM16 frames.",
        });
        return;
      }

      switch (msg.type) {
        case "session.update": {
          const sessionPatch: Record<string, unknown> = { type: "realtime" };
          if (typeof msg.instructions === "string" && msg.instructions.trim()) {
            sessionPatch.instructions = msg.instructions.trim();
          }
          if (typeof msg.speaker === "string" && msg.speaker.trim()) {
            sessionPatch.audio = { output: { voice: msg.speaker.trim() } };
          }
          voiceSession.updateConfig(sessionPatch);
          safeSend(ws, { type: "session.updated" });
          break;
        }

        case "audio.append":
          if (typeof msg.audio === "string" && msg.audio.length > 0) {
            const bytes = Buffer.from(msg.audio, "base64");
            if (bytes.byteLength >= 2) {
              await voiceSession.send(bufferToInt16Array(bytes));
            }
          }
          break;

        case "audio.commit":
          voiceSession.sendEvent("input_audio_buffer.commit");
          await voiceSession.answer({});
          break;

        case "text.input":
          if (typeof msg.text === "string" && msg.text.trim().length > 0) {
            const trimmed = msg.text.trim();
            safeSend(ws, {
              type: "transcript.delta",
              role: "user",
              text: trimmed,
            });
            voiceSession.sendEvent("conversation.item.create", {
              item: {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: trimmed }],
              },
            });
            await voiceSession.answer({});
          }
          break;

        case "response.cancel":
          voiceSession.sendEvent("response.cancel");
          safeSend(ws, { type: "response.cancelled" });
          break;

        default:
          safeSend(ws, {
            type: "error",
            code: "UNKNOWN_EVENT",
            message: "Unknown voice realtime message type.",
          });
      }
    },

    close(ws: ServerWebSocket<VoiceRealtimeSocketData>) {
      ws.data.voiceSession?.close();
      ws.data.voiceSession = undefined;
    },
  };
}
