import type { ServerWebSocket } from "bun";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { MatrixVoiceEngine, RealtimeVoiceProvider } from "./mastra-voice.ts";

export interface VoiceRealtimeSocketData {
  sessionId?: string;
  speaker?: string;
  language?: string;
  modelTier?: ModelTier;
  sampleRate?: number;
  voiceSession?: RealtimeVoiceProvider;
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

function safeSend(ws: ServerWebSocket<VoiceRealtimeSocketData>, payload: Record<string, unknown>): void {
  try {
    ws.send(JSON.stringify(payload));
  } catch {
    // socket already closed
  }
}

/**
 * Creates Bun `WebSocketHandler` callbacks bound to `MatrixVoiceEngine` for
 * bidirectional realtime voice streaming over
 * `{MASTRA_API_PREFIX}/matrix/voice/realtime`.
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
      ws.data.voiceSession = voiceSession;

      voiceSession.on("writing", (payload) => {
        safeSend(ws, {
          type: "transcript.delta",
          role: payload.role,
          text: payload.text,
        });
      });

      voiceSession.on("speaking", (payload) => {
        if (!payload.audio) return;
        safeSend(ws, {
          type: "audio.delta",
          audio: payload.audio,
          mimeType: payload.mimeType ?? "audio/wav",
        });
      });

      voiceSession.on("turnComplete", (payload) => {
        safeSend(ws, {
          type: "turn.complete",
          text: payload.text ?? "",
        });
      });

      voiceSession.on("error", (payload) => {
        safeSend(ws, {
          type: "error",
          code: payload.code ?? "VOICE_REALTIME_ERROR",
          message: payload.message,
        });
      });

      try {
        await voiceSession.connect();
        const status = await voiceEngine.getStatus();
        safeSend(ws, {
          type: "session.ready",
          mode: voiceSession.mode,
          sttProvider: status.stt.provider,
          sttEnabled: status.stt.enabled,
          ttsProvider: status.tts.provider,
          ttsEnabled: status.tts.enabled,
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
        await voiceSession.send(bytes);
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
        case "session.update":
          voiceSession.updateConfig({
            instructions: msg.instructions,
            speaker: msg.speaker,
            language: msg.language,
            modelTier: msg.modelTier,
            sampleRate: msg.sampleRate,
          });
          safeSend(ws, { type: "session.updated" });
          break;

        case "audio.append":
          if (typeof msg.audio === "string" && msg.audio.length > 0) {
            const bytes = Buffer.from(msg.audio, "base64");
            await voiceSession.send(bytes);
          }
          break;

        case "audio.commit":
          await voiceSession.answer();
          break;

        case "text.input":
          if (typeof msg.text === "string" && msg.text.trim().length > 0) {
            await voiceSession.sendText(msg.text);
          }
          break;

        case "response.cancel":
          voiceSession.cancel();
          safeSend(ws, { type: "response.cancelled" });
          break;

        default:
          safeSend(ws, {
            type: "error",
            code: "UNKNOWN_EVENT",
            message: `Unknown voice realtime message type.`,
          });
      }
    },

    close(ws: ServerWebSocket<VoiceRealtimeSocketData>) {
      ws.data.voiceSession?.close();
      ws.data.voiceSession = undefined;
    },
  };
}
