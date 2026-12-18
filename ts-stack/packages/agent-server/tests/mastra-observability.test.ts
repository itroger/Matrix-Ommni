import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { scoreTraces, scoreTracesWorkflow } from "@mastra/core/evals/scoreTraces";
import { SpanType } from "@mastra/core/observability";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { SensitiveDataFilter } from "@mastra/observability";
import { loadCoreConfig, type MatrixPostgresStore } from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { z } from "zod";
import { MatrixEvalsEngine } from "../src/mastra/evals/mastra-evals.ts";
import { createUnifiedMastra, registerScorersOnMastra } from "../src/mastra/hub.ts";
import { MatrixMCPHub } from "../src/mastra/mcp/mastra-mcp.ts";
import { createMatrixObservability } from "../src/mastra/observability/mastra-observability.ts";
import { mountMastraStudioAndAdapter } from "../src/mastra/studio.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";

/**
 * Deterministic AI SDK v2 mock language model compatible with Mastra Agent `.generate()`.
 */
function createMockLanguageModel(replyText: string) {
  return {
    specificationVersion: "v2" as const,
    provider: "mock-observability-provider",
    modelId: "mock-observability-model",
    supportedUrls: {},
    async doGenerate() {
      return {
        content: [{ type: "text" as const, text: replyText }],
        finishReason: "stop" as const,
        usage: { inputTokens: 14, outputTokens: 22, totalTokens: 36 },
        warnings: [],
      };
    },
    async doStream() {
      const chunks = replyText.split(/(?<=\s)/);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t1" });
          for (const chunk of chunks) {
            controller.enqueue({ type: "text-delta", id: "t1", delta: chunk });
          }
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 14, outputTokens: 22, totalTokens: 36 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

function createFakePgStore(): MatrixPostgresStore {
  return {
    getSession: async () => null,
    saveEvalRun: async () => {},
    listEvalRuns: async () => [],
  } as unknown as MatrixPostgresStore;
}

describe("Mastra v1 native Observability (@mastra/observability, MastraStorageExporter)", () => {
  test("SensitiveDataFilter redacts secret keys and tokens across span fields", () => {
    const processor = new SensitiveDataFilter();
    const fakeSpan = {
      input: {
        prompt: "Using key sk-proj-abcdefghijklmnopqrstuvwxyz1234567890 for auth",
        nested: {
          password: "my-password",
          authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
        },
      },
      output: "ok",
      metadata: {
        token: "secret-token-value",
        safeField: "keep-me",
      },
    } as unknown as Parameters<SensitiveDataFilter["process"]>[0];

    const processed = processor.process(fakeSpan)!;
    expect(processed).toBe(fakeSpan);

    const input = processed.input as Record<string, unknown>;
    expect(input.nested && (input.nested as Record<string, unknown>).password).toBe("[REDACTED]");
    expect((input.nested as Record<string, unknown>).authorization).toBe("[REDACTED]");

    const metadata = processed.metadata as Record<string, unknown>;
    expect(metadata.token).toBe("[REDACTED]");
    expect(metadata.safeField).toBe("keep-me");
  });

  test("OBSERVABILITY_ENABLED=false returns undefined so Mastra boots without observability", () => {
    const config = loadCoreConfig({ OBSERVABILITY_ENABLED: "false" });
    expect(createMatrixObservability(config)).toBeUndefined();
  });

  test("new Mastra({ storage, observability }) captures Agent.generate() spans via MastraStorageExporter", async () => {
    const config = loadCoreConfig({
      OBSERVABILITY_SERVICE_NAME: "matrix-observability-test",
      OBSERVABILITY_SAMPLING: "always",
      OBSERVABILITY_EXCLUDE_SPAN_TYPES: "",
    });
    const observability = createMatrixObservability(config);
    expect(observability).toBeDefined();

    const storage = new InMemoryStore({ id: "obs-test-store" });
    const echoTool = createTool({
      id: "echo-tool",
      description: "Echoes a message",
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
      execute: async (input) => ({ echoed: input.text }),
    });
    const agent = new Agent({
      id: "obs-test-agent",
      name: "Observability Test Agent",
      instructions: "Respond concisely with valid Markdown.",
      model: createMockLanguageModel(
        "Here is a concise answer:\n```ts\nconst ok = true;\n```",
      ) as never,
      tools: { echoTool },
    });

    const mastra = new Mastra({
      storage,
      observability: observability!,
      agents: { obsTestAgent: agent },
    });

    const result = await mastra.getAgent("obsTestAgent").generate("Explain TypeScript const.");
    expect(result.text).toContain("const ok = true;");
    expect(result.traceId).toMatch(/^[0-9a-f]{1,32}$/);

    await observability!.flush();

    const obsStore = await storage.getStore("observability");
    const listed = await obsStore.listTraces({ pagination: { page: 0, perPage: 10 } });
    expect(listed.spans.length).toBeGreaterThanOrEqual(1);

    const rootSpanRecord = listed.spans[0]!;
    expect(rootSpanRecord.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(rootSpanRecord.spanType).toBe(SpanType.AGENT_RUN);

    // Hydrated RecordedTrace works via ObservabilityEntrypoint.getRecordedTrace
    const recorded = await mastra.observability!.getRecordedTrace!({
      traceId: rootSpanRecord.traceId,
    });
    expect(recorded).not.toBeNull();
    expect(recorded!.traceId).toBe(rootSpanRecord.traceId);
    expect(recorded!.rootSpan.type).toBe(SpanType.AGENT_RUN);
  });

  test("sampling strategy NEVER drops spans without persisting to storage", async () => {
    const config = loadCoreConfig({
      OBSERVABILITY_SERVICE_NAME: "matrix-never-sample",
      OBSERVABILITY_SAMPLING: "never",
      OBSERVABILITY_EXCLUDE_SPAN_TYPES: "",
    });
    const observability = createMatrixObservability(config)!;
    const storage = new InMemoryStore({ id: "obs-never-store" });
    const agent = new Agent({
      id: "never-agent",
      name: "Never Sampled Agent",
      instructions: "Say hi.",
      model: createMockLanguageModel("Hello!") as never,
    });

    const mastra = new Mastra({
      storage,
      observability,
      agents: { neverAgent: agent },
    });

    await mastra.getAgent("neverAgent").generate("Hi");
    await observability.flush();

    const obsStore = await storage.getStore("observability");
    const listed = await obsStore.listTraces({ pagination: { page: 0, perPage: 10 } });
    expect(listed.spans.length).toBe(0);
  });

  test("native scoreTraces workflow scores captured Agent traces and persists scores", async () => {
    const config = loadCoreConfig({
      OBSERVABILITY_SERVICE_NAME: "matrix-score-traces-test",
      OBSERVABILITY_SAMPLING: "always",
      OBSERVABILITY_EXCLUDE_SPAN_TYPES: "",
    });
    const observability = createMatrixObservability(config)!;
    const storage = new InMemoryStore({ id: "obs-score-store" });
    const evalsEngine = new MatrixEvalsEngine({});

    const agent = new Agent({
      id: "scorable-agent",
      name: "Scorable Agent",
      instructions: "Give a concise answer with valid Markdown.",
      model: createMockLanguageModel(
        "Use `const` for immutable bindings.\n```ts\nconst x = 42;\n```",
      ) as never,
    });

    const mastra = new Mastra({
      storage,
      observability,
      agents: { scorableAgent: agent },
    });
    registerScorersOnMastra(mastra, evalsEngine);
    // Mirror createUnifiedMastra's internal workflow registration
    if (!mastra.__hasInternalWorkflow?.(scoreTracesWorkflow.id)) {
      mastra.__registerInternalWorkflow(scoreTracesWorkflow);
    }

    // Generate two traced runs
    await mastra.getAgent("scorableAgent").generate("How do I declare a constant in TS?");
    await mastra.getAgent("scorableAgent").generate("Show a short TS example.");
    await observability.flush();

    const obsStore = await storage.getStore("observability");
    const listed = await obsStore.listTraces({ pagination: { page: 0, perPage: 10 } });
    expect(listed.spans.length).toBe(2);
    const traceIds = listed.spans.map((s) => s.traceId);

    await mastra.startWorkers();
    try {
      await scoreTraces({
        scorerId: "matrix-response-conciseness",
        targets: [{ traceId: traceIds[0]! }],
        mastra,
      });
    } finally {
      await mastra.stopWorkers();
    }
    await observability.flush();

    const scoreList = await obsStore.listScores({
      filters: { traceId: traceIds[0]! },
      pagination: { page: 0, perPage: 50 },
    });
    const scorerIds = new Set(scoreList.scores.map((s) => s.scorerId));
    expect(scorerIds.has("matrix-response-conciseness")).toBe(true);
  });

  test("@mastra/hono adapter (/api/mastra/observability/traces) serves native traces end-to-end", async () => {
    const config = loadCoreConfig({
      OBSERVABILITY_ENABLED: "true",
      OBSERVABILITY_SERVICE_NAME: "matrix-http-obs-test",
      OBSERVABILITY_SAMPLING: "always",
      OBSERVABILITY_EXCLUDE_SPAN_TYPES: "",
    });
    const fakeStore = createFakePgStore();
    const mcpHub = new MatrixMCPHub({ enableAppleScripts: false });
    const evalsEngine = new MatrixEvalsEngine({});
    const observability = createMatrixObservability(config);

    const mastra = createUnifiedMastra({
      config,
      storage: new InMemoryStore({ id: "obs-http-test-store" }),
      mcpHub,
      observability,
    });
    registerScorersOnMastra(mastra, evalsEngine);

    const agent = new Agent({
      id: "http-obs-agent",
      name: "HTTP Observability Agent",
      instructions: "Reply concisely.",
      model: createMockLanguageModel("Short and valid reply.") as never,
    });
    mastra.addAgent(agent, "httpObsAgent");

    const app = new Hono();
    registerMastraRoutes(app, "/api/mastra/matrix", {
      store: fakeStore,
      ragEngine: {} as never,
      networkEngine: {} as never,
      evalsEngine,
    });

    const studioMount = mountMastraStudioAndAdapter(app, { mastra, config });
    await studioMount.ready;

    // Trigger an agent run to produce a trace
    await mastra.getAgent("httpObsAgent").generate("Say something brief.");
    await observability!.flush();

    const obsRes = await app.request("/api/mastra/observability/traces");
    expect(obsRes.status).toBe(200);
    const obsBody = (await obsRes.json()) as {
      spans?: Array<{ traceId: string; spanType: string }>;
    };
    expect(obsBody.spans).toBeDefined();
    expect(obsBody.spans!.length).toBeGreaterThanOrEqual(1);
    expect(obsBody.spans![0]!.spanType).toBe(SpanType.AGENT_RUN);
  });
});
