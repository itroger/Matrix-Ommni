import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import {
  createContentSimilarityScorer,
  createKeywordCoverageScorer,
  createTextualDifferenceScorer,
} from "@mastra/evals/scorers/prebuilt";
import { Memory } from "@mastra/memory";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { Hono } from "hono";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { MastraChatEngine } from "../src/engines/mastra-engine.ts";
import { QuestionGate } from "../src/forms/question-gate.ts";
import {
  createCodeBlockValidityScorer,
  createResponseConcisenessScorer,
  MatrixEvalsEngine,
} from "../src/mastra/evals/mastra-evals.ts";
import { registerScorersOnMastra } from "../src/mastra/hub.ts";
import { MatrixGuardrailsEngine } from "../src/mastra/processors/mastra-guardrails.ts";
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
    memory,
    buildInputProcessors: () => [],
    getMemoryCallOptions: (session: Session) => ({
      thread: { id: session.id, title: session.title, metadata: { mode: session.mode } },
      resource: "matrix-test-user",
    }),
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
    questionGate: new QuestionGate(bus),
    memoryBridge: { listMemories: async () => [], getPromptContext: async () => "" } as any,
    bus,
    evalsEngine,
    guardrailsEngine,
    mastra,
  });

  const app = new Hono();
  registerMastraRoutes(app, "/api/mastra/matrix", {
    store: store as any,
    ragEngine: {} as any,
    networkEngine: {} as any,
    evalsEngine,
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

  test("guardrail LLM processors default to local even when cloud is configured", () => {
    const resolvedTiers: string[] = [];
    const model = createMockLanguageModel("local-fast", () => "safe", []);
    const modelRouter = {
      getCloudStatus: () => ({
        configured: true,
        provider: "deepseek",
        model: "deepseek-flash",
        baseUrl: "https://api.deepseek.com/v1",
      }),
      listLocalModels: () => [{ id: "local-fast", role: "fast" }],
      resolve: (tier: string, _mode: string, modelId?: string) => {
        resolvedTiers.push(`${tier}:${modelId ?? "default"}`);
        return { model, modelId: "local-fast", provider: "mlx", isLocal: true };
      },
    };
    const guardrails = new MatrixGuardrailsEngine({
      config: {
        GUARDRAILS_ENABLED: true,
        GUARDRAILS_PROMPT_INJECTION_STRATEGY: "warn",
      },
      modelRouter: modelRouter as any,
    });

    guardrails.buildInputProcessors();

    expect(resolvedTiers).toEqual(["local:local-fast"]);
  });

  test("MatrixGuardrailsEngine reports active processors and redacts PII via checkText", async () => {
    const { guardrailsEngine } = createHarness({
      env: {
        GUARDRAILS_ENABLED: "true",
        GUARDRAILS_INPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_REGEX_PRESETS: "secrets,pii",
      },
    });

    const statusBody = guardrailsEngine.getStatus();
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.activeInputProcessors.some((p) => p.id === "unicode-normalizer")).toBe(true);
    expect(statusBody.activeInputProcessors.some((p) => p.id === "regex-filter")).toBe(true);
    expect(statusBody.activeOutputProcessors.some((p) => p.id === "regex-filter")).toBe(true);

    const checkBody = await guardrailsEngine.checkText({
      phase: "input",
      text: "Contact bob@example.com for details",
      presets: ["pii"],
      strategy: "redact",
    });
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
      output: [{ id: "2", role: "assistant", content: '```json\n{"ok": true}\n```' }] as any,
    });
    expect(validCode.score).toBe(1);

    const invalidCode = await codeValidity.run({
      input: { inputMessages: [{ id: "1", role: "user", content: "Give JSON" }] } as any,
      output: [{ id: "2", role: "assistant", content: "```json\n{invalid json}\n```" }] as any,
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

  test("evalsEngine.runScorerById executes registered scorers and rejects unknown scorer IDs", async () => {
    const { evalsEngine } = createHarness();

    const runBody = await evalsEngine.runScorerById("codeBlockValidity", {
      input: "Return a JSON object",
      output: '```json\n{"status":"ok"}\n```',
    });
    expect(runBody.scorerId).toBe("matrix-code-block-validity");
    expect(runBody.score).toBe(1);

    await expect(
      evalsEngine.runScorerById("does-not-exist", { input: "hi", output: "hello" }),
    ).rejects.toThrow("not found");
  });
});
