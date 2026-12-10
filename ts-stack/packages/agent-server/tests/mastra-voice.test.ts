import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { OpenAIRealtimeVoice } from "@mastra/voice-openai-realtime";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import { MatrixVoiceEngine, streamToBuffer } from "../src/voice/mastra-voice.ts";

describe("MatrixVoiceEngine (@mastra/voice-openai + @mastra/voice-openai-realtime)", () => {
  test("transcribe() and synthesize() route through CompositeVoice and @mastra/voice-openai", async () => {
    const calls: Array<{ url: string; method: string; contentType: string }> = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      if (url.startsWith("http")) {
        calls.push({
          url,
          method: init?.method ?? "GET",
          contentType: headers.get("content-type") ?? "",
        });
      }

      if (url.endsWith("/audio/transcriptions")) {
        expect(headers.get("authorization")).toBe("Bearer test-stt-key");
        return Response.json({ text: "你好，Mastra Voice 识别成功" });
      }
      if (url.endsWith("/audio/speech")) {
        expect(headers.get("authorization")).toBe("Bearer test-tts-key");
        const body = JSON.parse(String(init?.body)) as {
          model: string;
          input: string;
          voice: string;
          response_format: string;
        };
        expect(body.model).toBe("tts-1");
        expect(body.voice).toBe("nova");
        expect(body.input).toBe("测试语音合成");
        expect(body.response_format).toBe("mp3");
        return new Response(Buffer.from("FAKE_MP3_BYTES"), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const config = loadCoreConfig({
      VOICE_STT_BASE_URL: "http://127.0.0.1:8084/v1",
      VOICE_STT_API_KEY: "test-stt-key",
      VOICE_STT_MODEL: "whisper-1",
      VOICE_TTS_BASE_URL: "http://127.0.0.1:8084/v1",
      VOICE_TTS_API_KEY: "test-tts-key",
      VOICE_TTS_MODEL: "tts-1",
      VOICE_TTS_SPEAKER: "alloy",
    });

    const engine = new MatrixVoiceEngine({ config, fetchImpl: mockFetch });

    // Status reflects native @mastra/voice-openai STT & TTS
    const status = await engine.getStatus();
    expect(status.stt.enabled).toBe(true);
    expect(status.stt.provider).toBe("openai");
    expect(status.tts.enabled).toBe(true);
    expect(status.tts.provider).toBe("openai");
    expect(status.realtime.mode).toBe("upstream-ws");
    expect(status.realtime.enabled).toBe(false);
    expect(status.speakers.length).toBeGreaterThan(0);

    // STT via @mastra/voice-openai
    const stt = await engine.transcribe(Buffer.from("fake-wav-data"), {
      filetype: "wav",
      language: "zh",
    });
    expect(stt.text).toBe("你好，Mastra Voice 识别成功");
    expect(stt.language).toBe("zh");
    expect(stt.provider).toBe("openai");

    // TTS via @mastra/voice-openai
    const tts = await engine.synthesize("测试语音合成", { speaker: "nova", format: "mp3" });
    expect(tts.contentType).toBe("audio/mpeg");
    expect(tts.speaker).toBe("nova");
    expect(tts.provider).toBe("openai");
    const audioBytes = await streamToBuffer(tts.stream);
    expect(audioBytes.toString("utf8")).toBe("FAKE_MP3_BYTES");

    expect(calls.length).toBe(2);
  });

  test("REST route GET /api/mastra/matrix/voice/status reports STT/TTS configuration", async () => {
    const config = loadCoreConfig({
      VOICE_STT_BASE_URL: "http://127.0.0.1:8084/v1",
      VOICE_TTS_BASE_URL: "http://127.0.0.1:8084/v1",
      VOICE_TTS_FALLBACK_MACOS_SAY: "false",
    });
    const voiceEngine = new MatrixVoiceEngine({ config });

    const app = new Hono();
    registerMastraRoutes(app, "/api/mastra/matrix", {
      store: {} as never,
      workflowEngine: {} as never,
      ragEngine: {} as never,
      networkEngine: {} as never,
      evalsEngine: {} as never,
      voiceEngine,
    });

    const statusRes = await app.request("/api/mastra/matrix/voice/status");
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      stt: { enabled: boolean; provider: string };
      tts: { enabled: boolean; provider: string };
    };
    expect(statusBody.stt.enabled).toBe(true);
    expect(statusBody.stt.provider).toBe("openai");
    expect(statusBody.tts.enabled).toBe(true);
    expect(statusBody.tts.provider).toBe("openai");
  });

  test("createRealtimeSession() returns null when unconfigured and OpenAIRealtimeVoice when configured", async () => {
    const unconfigured = new MatrixVoiceEngine({
      config: loadCoreConfig({
        VOICE_TTS_FALLBACK_MACOS_SAY: "false",
      }),
    });
    expect(unconfigured.createRealtimeSession()).toBeNull();
    expect((await unconfigured.getStatus()).realtime.enabled).toBe(false);

    const configured = new MatrixVoiceEngine({
      config: loadCoreConfig({
        VOICE_REALTIME_URL: "wss://127.0.0.1:9999/v1/realtime",
        VOICE_REALTIME_API_KEY: "test-realtime-key",
        VOICE_REALTIME_MODEL: "gpt-4o-realtime-preview",
        VOICE_TTS_FALLBACK_MACOS_SAY: "false",
      }),
    });
    const session = configured.createRealtimeSession({ speaker: "nova" });
    expect(session).toBeInstanceOf(OpenAIRealtimeVoice);
    const status = await configured.getStatus();
    expect(status.realtime.enabled).toBe(true);
    expect(status.realtime.provider).toBe("openai-realtime");
    expect(status.realtime.mode).toBe("upstream-ws");
    session?.close();
  });
});
