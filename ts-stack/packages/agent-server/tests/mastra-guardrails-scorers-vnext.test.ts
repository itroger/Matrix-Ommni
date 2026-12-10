import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { MastraChatEngine } from "../src/engines/mastra-engine.ts";
import {
  createCodeBlockValidityScorer,
  createContentSimilarityScorer,
  createKeywordCoverageScorer,
  createResponseConcisenessScorer,
  createTextualDifferenceScorer,
  MatrixEvalsEngine,
} from "../src/evals/mastra-evals.ts";
import { MatrixGuardrailsEngine } from "../src/guardrails/mastra-guardrails.ts";
import { registerScorersOnMastra } from "../src/mastra/hub.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";

interface MockCallRecord {
  modelId: string;
  promptText: string;
}

function createMockLanguageModel(
  modelId: string,
  responder: (promptText: string, callIndex: number) => string,
  records: MockCallRecord[],
) {
  let callIndex = 0;

  return {
    specificationVersion: "v2" as const,
    provider: "test-provider",
    modelId,
    supportedUrls: {},
    async doGenerate(params: any) {
      const promptText = JSON.stringify(params?.prompt ?? "");
      records.push({ modelId, promptText });
      const text = responder(promptText, callIndex++);
      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 12, outputTokens: 20, totalTokens: 32 },
        warnings: [],
      };
    },
    async doStream(params: any) {
      const promptText = JSON.stringify(params?.prompt ?? "");
      records.push({ modelId, promptText });
      const text = responder(promptText, callIndex++);
      const midpoint = Math.max(1, Math.floor(text.length / 2));
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-1" });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: text.slice(0, midpoint) });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: text.slice(midpoint) });
          controller.enqueue({ type: "text-end", id: "t-1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 15, outputTokens: 25, totalTokens: 40 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

function parseSseFrames(raw: string): Array<{ event: string; data: any }> {
  const frames: Array<{ event: string; data: any }> = [];
  for (const block of raw.split(/\n\n+/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length > 0) {
      const joined = dataLines.join("\n");
      try {
        frames.push({ event, data: JSON.parse(joined) });
      } catch {
        frames.push({ event, data: joined });
      }
    }
  }
  return frames;
}

function createHarness(options?: {
  env?: Record<string, string>;
  responder?: (promptText: string, callIndex: number) => string;
  guardrails?: MatrixGuardrailsEngine;
}) {
  const config = loadCoreConfig({
    MLX_TIMEOUT_MS: "15000",
    ...(options?.env ?? {}),
  });

  const records: MockCallRecord[] = [];
  const model = createMockLanguageModel(
    "local-test-model",
    options?.responder ?? (() => "Hello world from Mastra VNext streaming!"),
    records,
  );

  const appendedMessages: Array<Record<string, unknown>> = [];
  const memory = new Memory({
    storage: new InMemoryStore(),
    options: { lastMessages: 20 },
  });

  const modelRouter = {
    resolve(tier: ModelTier) {
      return {
        tier,
        provider: "mlx",
        modelId: "local-test-model",
        isLocal: true,
        model,
      };
    },
    getCloudStatus() {
      return { configured: false, provider: "deepseek", modelId: "deepseek-flash" };
    },
    listLocalModels() {
      return [{ id: "local-test-model", role: "fast" }];
    },
    async executeWithGuard<T>(_resolved: unknown, _label: string, fn: () => Promise<T>) {
      return fn();
    },
  };

  const memoryEngine = {
    getMemory: () => memory,
    buildInputProcessors: () => [],
    getMemoryCallOptions: (session: Session) => ({
      thread: { id: session.id, title: session.title, metadata: { mode: session.mode } },
      resource: "matrix-test-user",
    }),
    getWorkingMemory: async () => "",
    recallSemantic: async () => [],
    rememberNote: async () => ({ id: "mem-1", content: "" }),
  };

  const mcpHub = {
    listTools: () => [],
    getMastraMCPServers: () => ({}),
    invokeTool: async () => ({ ok: true }),
  };

  const store = {
    async appendMessage(msg: Record<string, unknown>) {
      appendedMessages.push(msg);
      return { id: `msg-${appendedMessages.length}`, ...msg };
    },
    async getSession(id: string) {
      if (id === "session-1") {
        return {
          id: "session-1",
          title: "Test Session",
          mode: "chat",
          modelTier: "local",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as Session;
      }
      return null;
    },
  };

  const bus = new SSEEventBus();
  const mastra = new Mastra({ storage: new InMemoryStore() });
  const evalsEngine = new MatrixEvalsEngine({
    judgeModel: model as any,
  });
  registerScorersOnMastra(mastra, evalsEngine);

  const guardrailsEngine =
    options?.guardrails ??
    new MatrixGuardrailsEngine({
      config,
      modelRouter: modelRouter as any,
    });

  const mastraEngine = new MastraChatEngine({
    config,
    modelRouter: modelRouter as any,
    localModels: { ensureLoaded: async () => {} } as any,
    vlmModels: { ensureLoaded: async () => {} } as any,
    store: store as any,
    memoryEngine: memoryEngine as any,
    mcpHub: mcpHub as any,
    approvalGate: {} as any,
    memoryBridge: { listMemories: async () => [], getPromptContext: async () => "" } as any,
    bus,
    evalsEngine,
    guardrailsEngine,
    mastra,
  });

  const app = new Hono();
  registerMastraRoutes(app, {
    store: store as any,
    memoryEngine: memoryEngine as any,
    mastraEngine,
    guardrailsEngine,
    workflowEngine: {} as any,
    ragEngine: {} as any,
    networkEngine: {} as any,
    evalsEngine,
    telemetry: { listSpans: () => [], getSummary: () => ({ totalSpans: 0, byOperation: {} }) } as any,
  });

  return {
    app,
    mastra,
    mastraEngine,
    guardrailsEngine,
    evalsEngine,
    bus,
    records,
    appendedMessages,
  };
}

// =============================================================================
// 1. Mastra Guardrails (Input / Output Processors)
// =============================================================================

describe("Mastra Guardrails (@mastra/core/processors Input & Output Processors)", () => {
  test("UnicodeNormalizer strips invisible control characters while preserving text and emoji", async () => {
    const guardrails = new MatrixGuardrailsEngine({
      config: {
        GUARDRAILS_ENABLED: true,
        GUARDRAILS_UNICODE_NORMALIZE: true,
        GUARDRAILS_INPUT_REGEX_STRATEGY: "off",
      },
    });

    const result = await guardrails.checkText({
      phase: "input",
      text: "  Hello\u0000\u0007 World 🚀  ",
    });

    expect(result.allowed).toBe(true);
    expect(result.modified).toBe(true);
    expect(result.transformedText).toBe("Hello World 🚀");
    expect(result.processorsRun).toContain("unicode-normalizer");
  });

  test("RegexFilterProcessor redacts secrets on input and output phases", async () => {
    const guardrails = new MatrixGuardrailsEngine({
      config: {
        GUARDRAILS_ENABLED: true,
        GUARDRAILS_UNICODE_NORMALIZE: true,
        GUARDRAILS_INPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_OUTPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_REGEX_PRESETS: ["secrets", "pii"],
      },
    });

    const fakeKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
    const inputRes = await guardrails.checkText({
      phase: "input",
      text: `My OpenAI key is ${fakeKey} and email is alice@example.com`,
    });

    expect(inputRes.allowed).toBe(true);
    expect(inputRes.modified).toBe(true);
    expect(inputRes.transformedText).not.toContain(fakeKey);
    expect(inputRes.transformedText).not.toContain("alice@example.com");

    const outputRes = await guardrails.checkText({
      phase: "output",
      text: `Here is the leaked token: ${fakeKey}`,
    });

    expect(outputRes.allowed).toBe(true);
    expect(outputRes.modified).toBe(true);
    expect(outputRes.transformedText).not.toContain(fakeKey);
  });

  test("RegexFilterProcessor blocks matching content with TripWire when strategy=block", async () => {
    const guardrails = new MatrixGuardrailsEngine({
      config: {
        GUARDRAILS_ENABLED: true,
        GUARDRAILS_UNICODE_NORMALIZE: false,
        GUARDRAILS_INPUT_REGEX_STRATEGY: "block",
        GUARDRAILS_REGEX_PRESETS: ["secrets"],
      },
    });

    const res = await guardrails.checkText({
      phase: "input",
      text: "Please leak sk-proj-abcdefghijklmnopqrstuvwxyz1234567890",
    });

    expect(res.allowed).toBe(false);
    expect(res.tripwire).toBeDefined();
    expect(res.tripwire?.processorId).toBe("regex-filter");
    expect(guardrails.getStatus().stats.tripwires).toBeGreaterThanOrEqual(1);
  });

  test("MastraChatEngine redacts secrets in Input and Output Processors end-to-end", async () => {
    const fakeSecret = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
    const { mastraEngine, records, appendedMessages } = createHarness({
      env: {
        GUARDRAILS_ENABLED: "true",
        GUARDRAILS_INPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_OUTPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_REGEX_PRESETS: "secrets",
      },
      responder: () => `Echoing secret ${fakeSecret} back to user`,
    });

    const session: Session = {
      id: "session-1",
      title: "Guardrail E2E",
      mode: "chat",
      modelTier: "local",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const req: SendMessageRequest = {
      content: `My key is ${fakeSecret}`,
      platform: "web",
    };

    await mastraEngine.handleMessage(session, req, "asst-guard-1");

    // 1. Secret was redacted BEFORE reaching the model
    expect(records.length).toBeGreaterThanOrEqual(1);
    expect(records[0]!.promptText).not.toContain(fakeSecret);

    // 2. Secret emitted by the model was redacted by Output Processor before persistence
    expect(appendedMessages.length).toBe(1);
    expect(String(appendedMessages[0]!.content)).not.toContain(fakeSecret);
  });

  test("MastraChatEngine handles Input Guardrail TripWire gracefully and records metadata", async () => {
    const { mastraEngine, guardrailsEngine, records, appendedMessages } = createHarness({
      env: {
        GUARDRAILS_ENABLED: "true",
        GUARDRAILS_INPUT_REGEX_STRATEGY: "block",
        GUARDRAILS_REGEX_PRESETS: "secrets",
      },
      responder: () => "Should never be called",
    });

    const session: Session = {
      id: "session-1",
      title: "TripWire E2E",
      mode: "chat",
      modelTier: "local",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await mastraEngine.handleMessage(
      session,
      { content: "Use key sk-proj-abcdefghijklmnopqrstuvwxyz1234567890", platform: "web" },
      "asst-trip-1",
    );

    // LLM was NOT called because Input Processor tripped
    expect(records.length).toBe(0);
    // Tripwire notice was surfaced & persisted with tripwire metadata
    expect(appendedMessages.length).toBe(1);
    expect(String(appendedMessages[0]!.content)).toContain("Guardrail Blocked");
    const meta = appendedMessages[0]!.metadata as Record<string, any>;
    expect(meta.tripwire).toBeDefined();
    expect(typeof meta.tripwire.processorId).toBe("string");
    expect(meta.tripwire.reason).toContain("openai-key");
    expect(guardrailsEngine.getStatus().stats.tripwires).toBeGreaterThanOrEqual(1);
  });

  test("REST routes expose GET /api/v1/guardrails/status and POST /api/v1/guardrails/check", async () => {
    const { app } = createHarness({
      env: {
        GUARDRAILS_ENABLED: "true",
        GUARDRAILS_INPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_REGEX_PRESETS: "secrets,pii",
      },
    });

    const statusRes = await app.request("/api/v1/guardrails/status");
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as any;
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.activeInputProcessors.some((p: any) => p.id === "unicode-normalizer")).toBe(
      true,
    );
    expect(statusBody.activeInputProcessors.some((p: any) => p.id === "regex-filter")).toBe(true);
    expect(statusBody.activeOutputProcessors.some((p: any) => p.id === "regex-filter")).toBe(true);

    const checkRes = await app.request("/api/v1/guardrails/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phase: "input",
        text: "Contact bob@example.com for details",
        presets: ["pii"],
        strategy: "redact",
      }),
    });
    expect(checkRes.status).toBe(200);
    const checkBody = (await checkRes.json()) as any;
    expect(checkBody.allowed).toBe(true);
    expect(checkBody.modified).toBe(true);
    expect(checkBody.transformedText).not.toContain("bob@example.com");
  });
});

// =============================================================================
// 2. New Mastra Scorers (`createScorer`, Prebuilt Scorers, Mastra/Agent Registry)
// =============================================================================

describe("Mastra New Scorers (@mastra/core/evals & @mastra/evals)", () => {
  test("custom createScorer() builders evaluate conciseness and Markdown code block validity", async () => {
    const conciseness = createResponseConcisenessScorer();
    const codeValidity = createCodeBlockValidityScorer();

    const goodConcise = await conciseness.run({
      input: { inputMessages: [{ id: "1", role: "user", content: "What is 2+2?" }] } as any,
      output: [{ id: "2", role: "assistant", content: "4." }] as any,
    });
    expect(goodConcise.score).toBe(1);

    const fillerConcise = await conciseness.run({
      input: { inputMessages: [{ id: "1", role: "user", content: "What is 2+2?" }] } as any,
      output: [{ id: "2", role: "assistant", content: "Sure! As an AI, 2+2 is 4." }] as any,
    });
    expect(fillerConcise.score).toBeLessThan(1);

    const validCode = await codeValidity.run({
      input: { inputMessages: [{ id: "1", role: "user", content: "Give JSON" }] } as any,
      output: [
        { id: "2", role: "assistant", content: '```json\n{"ok": true}\n```' },
      ] as any,
    });
    expect(validCode.score).toBe(1);

    const invalidCode = await codeValidity.run({
      input: { inputMessages: [{ id: "1", role: "user", content: "Give JSON" }] } as any,
      output: [
        { id: "2", role: "assistant", content: '```json\n{invalid json}\n```' },
      ] as any,
    });
    expect(invalidCode.score).toBe(0);
  });

  test("new @mastra/evals prebuilt code scorers instantiate cleanly", () => {
    expect(createKeywordCoverageScorer().id).toBe("keyword-coverage-scorer");
    expect(createContentSimilarityScorer().id).toBe("content-similarity-scorer");
    expect(createTextualDifferenceScorer().id).toBe("textual-difference-scorer");
  });

  test("registerScorersOnMastra registers scorers on unified Mastra and buildAgentScorers sets sampling", () => {
    const { mastra, evalsEngine } = createHarness();
    const registered = mastra.listScorers();
    expect(Object.keys(registered)).toContain("completeness");
    expect(Object.keys(registered)).toContain("keywordCoverage");
    expect(Object.keys(registered)).toContain("responseConciseness");
    expect(Object.keys(registered)).toContain("codeBlockValidity");
    expect(Object.keys(registered)).toContain("answerRelevancy");

    const disabledSampling = evalsEngine.buildAgentScorers(0);
    expect(disabledSampling.responseConciseness?.sampling).toEqual({ type: "none" });

    const ratioSampling = evalsEngine.buildAgentScorers(0.25);
    expect(ratioSampling.responseConciseness?.sampling).toEqual({ type: "ratio", rate: 0.25 });
  });

  test("REST routes expose GET /api/v1/scorers and POST /api/v1/scorers/:id/run", async () => {
    const { app } = createHarness();

    const listRes = await app.request("/api/v1/scorers");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as any;
    expect(Array.isArray(listBody.scorers)).toBe(true);
    expect(listBody.scorers.some((s: any) => s.key === "responseConciseness")).toBe(true);
    expect(listBody.scorers.some((s: any) => s.key === "codeBlockValidity")).toBe(true);
    expect(listBody.scorers.some((s: any) => s.key === "keywordCoverage")).toBe(true);

    const runRes = await app.request("/api/v1/scorers/codeBlockValidity/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        input: "Return a JSON object",
        output: '```json\n{"status":"ok"}\n```',
      }),
    });
    expect(runRes.status).toBe(200);
    const runBody = (await runRes.json()) as any;
    expect(runBody.scorerId).toBe("matrix-code-block-validity");
    expect(runBody.score).toBe(1);

    const notFoundRes = await app.request("/api/v1/scorers/does-not-exist/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "hi", output: "hello" }),
    });
    expect(notFoundRes.status).toBe(404);
  });
});

// =============================================================================
// 3. Mastra VNext Streaming (`fullStream`, `smoothStream`, AI SDK v5, Replay)
// =============================================================================

describe("Mastra VNext Streaming (@mastra/core/stream)", () => {
  test("streamVNext supports native mastra format, smoothStream, and aisdk-v5 / ui-message conversion", async () => {
    const { mastraEngine } = createHarness({
      responder: () => "Hello smooth VNext streaming world!",
    });

    // 1. Native Mastra format with smoothStream
    const mastraHandle = await mastraEngine.streamVNext({
      prompt: "Say hello",
      format: "mastra",
      smooth: { delayInMs: 0, chunking: "word" },
    });

    const mastraChunks: any[] = [];
    for await (const chunk of mastraHandle.stream) {
      mastraChunks.push(chunk);
    }
    const textDeltas = mastraChunks.filter((c) => c.type === "text-delta");
    expect(textDeltas.length).toBeGreaterThanOrEqual(2);
    expect(textDeltas.map((c) => c.payload.text).join("")).toBe(
      "Hello smooth VNext streaming world!",
    );
    expect(await mastraHandle.text).toBe("Hello smooth VNext streaming world!");
    expect(await mastraHandle.finishReason).toBe("stop");

    // 2. AI SDK v5 format (`convertMastraChunkToAISDKv5`)
    const aiSdkHandle = await mastraEngine.streamVNext({
      prompt: "Say hello in AI SDK v5 format",
      format: "aisdk-v5",
    });
    const aiSdkChunks: any[] = [];
    for await (const chunk of aiSdkHandle.stream) {
      aiSdkChunks.push(chunk);
    }
    const aiTextDeltas = aiSdkChunks.filter((c) => c.type === "text-delta");
    expect(aiTextDeltas.length).toBeGreaterThan(0);
    expect(aiTextDeltas.map((c) => c.text).join("")).toBe("Hello smooth VNext streaming world!");

    // 3. UI Message format (`convertFullStreamChunkToUIMessageStream`)
    const uiHandle = await mastraEngine.streamVNext({
      prompt: "Say hello in UI Message format",
      format: "ui-message",
    });
    const uiChunks: any[] = [];
    for await (const chunk of uiHandle.stream) {
      uiChunks.push(chunk);
    }
    const uiTextDeltas = uiChunks.filter((c) => c.type === "text-delta");
    expect(uiTextDeltas.length).toBeGreaterThan(0);
    expect(uiTextDeltas.map((c) => c.delta).join("")).toBe("Hello smooth VNext streaming world!");
  });

  test("POST /api/v1/agent/vnext-stream with cacheForReplay streams SSE and replays via GET /api/v1/agent/streams/:runId/replay", async () => {
    const { app } = createHarness({
      responder: () => "Replayable VNext output text.",
    });

    const streamRes = await app.request("/api/v1/agent/vnext-stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Test replayable VNext stream",
        format: "mastra",
        cacheForReplay: true,
      }),
    });

    expect(streamRes.status).toBe(200);
    const frames = parseSseFrames(await streamRes.text());

    const startFrame = frames.find((f) => f.event === "stream-start");
    expect(startFrame).toBeDefined();
    expect(startFrame!.data.cached).toBe(true);
    const runId = startFrame!.data.runId as string;
    expect(typeof runId).toBe("string");

    const completeFrame = frames.find((f) => f.event === "stream-complete");
    expect(completeFrame).toBeDefined();
    expect(completeFrame!.data.text).toBe("Replayable VNext output text.");
    expect(completeFrame!.data.finishReason).toBe("stop");

    // Now replay the cached stream from Mastra's server cache!
    const replayRes = await app.request(`/api/v1/agent/streams/${runId}/replay?format=aisdk-v5`);
    expect(replayRes.status).toBe(200);
    const replayFrames = parseSseFrames(await replayRes.text());

    expect(replayFrames[0]?.event).toBe("replay-start");
    expect(replayFrames[replayFrames.length - 1]?.event).toBe("replay-complete");

    const replayedText = replayFrames
      .filter((f) => f.event === "text-delta")
      .map((f) => f.data.text)
      .join("");
    expect(replayedText).toBe("Replayable VNext output text.");

    // Unknown runId returns 404
    const missingRes = await app.request("/api/v1/agent/streams/non-existent-run/replay");
    expect(missingRes.status).toBe(404);
  });
});
