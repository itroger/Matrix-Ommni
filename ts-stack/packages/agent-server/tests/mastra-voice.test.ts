import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import {
  MatrixVoiceEngine,
  encodePcm16ToWav,
  streamToBuffer,
} from "../src/voice/mastra-voice.ts";

describe("MatrixVoiceEngine (@mastra/core/voice)", () => {
  test("encodes PCM16 mono frames into a valid RIFF/WAVE buffer", () => {
    const samples = new Int16Array([0, 1024, -1024, 32767, -32768]);
    const wav = encodePcm16ToWav(samples, 16_000);

    expect(wav.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav.subarray(8, 12).toString("ascii")).toBe("WAVE");
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(wav.readUInt16LE(22)).toBe(1);
    expect(wav.readUInt16LE(34)).toBe(16);
    expect(wav.readUInt32LE(40)).toBe(samples.byteLength);
    expect(wav.length).toBe(44 + samples.byteLength);
  });

  test("transcribe() and synthesize() route through CompositeVoice to OpenAI-compatible endpoints", async () => {
    const calls: Array<{ url: string; method: string; contentType: string }> = [];

    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      calls.push({
        url,
        method: init?.method ?? "GET",
        contentType: headers.get("content-type") ?? "",
      });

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

    // Status reflects both OpenAI-compatible STT & TTS + cascaded realtime
    const status = await engine.getStatus();
    expect(status.stt.enabled).toBe(true);
    expect(status.stt.provider).toBe("openai-compatible");
    expect(status.tts.enabled).toBe(true);
    expect(status.tts.provider).toBe("openai-compatible");
    expect(status.realtime.mode).toBe("cascaded");
    expect(status.speakers.length).toBeGreaterThan(0);

    // STT
    const stt = await engine.transcribe(Buffer.from("fake-wav-data"), {
      filename: "sample.wav",
      filetype: "wav",
      language: "zh",
    });
    expect(stt.text).toBe("你好，Mastra Voice 识别成功");
    expect(stt.language).toBe("zh");
    expect(stt.provider).toBe("openai-compatible");

    // TTS
    const tts = await engine.synthesize("测试语音合成", { speaker: "nova", format: "mp3" });
    expect(tts.contentType).toBe("audio/mpeg");
    expect(tts.speaker).toBe("nova");
    const audioBytes = await streamToBuffer(tts.stream);
    expect(audioBytes.toString("utf8")).toBe("FAKE_MP3_BYTES");

    expect(calls.length).toBe(2);
  });

  test("REST routes /api/v1/voice/* validate inputs and stream audio responses", async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/audio/transcriptions")) {
        return Response.json({ text: "REST STT OK" });
      }
      if (url.endsWith("/audio/speech")) {
        return new Response(Buffer.from([0x52, 0x49, 0x46, 0x46]), {
          status: 200,
          headers: { "Content-Type": "audio/wav" },
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof globalThis.fetch;

    const config = loadCoreConfig({
      VOICE_STT_BASE_URL: "http://127.0.0.1:8084/v1",
      VOICE_TTS_BASE_URL: "http://127.0.0.1:8084/v1",
      VOICE_TTS_FALLBACK_MACOS_SAY: "false",
    });
    const voiceEngine = new MatrixVoiceEngine({ config, fetchImpl: mockFetch });

    const app = new Hono();
    registerMastraRoutes(app, {
      store: {} as never,
      workflowEngine: {} as never,
      ragEngine: {} as never,
      networkEngine: {} as never,
      evalsEngine: {} as never,
      telemetry: {} as never,
      voiceEngine,
    });

    // GET /api/v1/voice/status
    const statusRes = await app.request("/api/v1/voice/status");
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { stt: { enabled: boolean }; tts: { enabled: boolean } };
    expect(statusBody.stt.enabled).toBe(true);
    expect(statusBody.tts.enabled).toBe(true);

    // GET /api/v1/voice/speakers
    const speakersRes = await app.request("/api/v1/voice/speakers");
    expect(speakersRes.status).toBe(200);
    const speakersBody = (await speakersRes.json()) as { speakers: Array<{ voiceId: string }> };
    expect(speakersBody.speakers.some((s) => s.voiceId === "alloy")).toBe(true);

    // POST /api/v1/voice/stt (JSON base64)
    const sttRes = await app.request("/api/v1/voice/stt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        audioBase64: Buffer.from("fake-audio").toString("base64"),
        filename: "clip.wav",
        mimeType: "audio/wav",
        language: "zh",
      }),
    });
    expect(sttRes.status).toBe(200);
    const sttJson = (await sttRes.json()) as { text: string };
    expect(sttJson.text).toBe("REST STT OK");

    // POST /api/v1/voice/tts (invalid empty text -> 400)
    const badTts = await app.request("/api/v1/voice/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "   " }),
    });
    expect(badTts.status).toBe(400);

    // POST /api/v1/voice/tts (valid -> binary audio)
    const ttsRes = await app.request("/api/v1/voice/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Hello voice", format: "wav" }),
    });
    expect(ttsRes.status).toBe(200);
    expect(ttsRes.headers.get("content-type")).toBe("audio/wav");
    expect(ttsRes.headers.get("x-voice-provider")).toBe("openai-compatible");
    const bytes = new Uint8Array(await ttsRes.arrayBuffer());
    expect(bytes.length).toBe(4);
  });

  test("RealtimeVoiceProvider emits error cleanly when committing empty buffer or unconfigured STT", async () => {
    const config = loadCoreConfig({
      VOICE_TTS_FALLBACK_MACOS_SAY: "false",
    });
    const engine = new MatrixVoiceEngine({ config });
    const session = engine.createRealtimeSession();

    const errors: Array<{ code?: string; message: string }> = [];
    session.on("error", (err) => errors.push(err));

    await session.connect();
    await session.answer();
    expect(errors.length).toBe(1);
    expect(errors[0]?.code).toBe("EMPTY_AUDIO_BUFFER");

    await session.send(new Int16Array([100, -100, 200, -200]));
    await session.answer();
    expect(errors.length).toBe(2);
    expect(errors[1]?.code).toBe("STT_NOT_CONFIGURED");

    session.close();
  });
});
