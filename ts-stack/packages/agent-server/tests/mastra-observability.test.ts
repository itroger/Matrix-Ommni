import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { scoreTraces } from "@mastra/core/evals/scoreTraces";
import { SamplingStrategyType, SpanType, type AnySpan } from "@mastra/core/observability";
import { InMemoryStore } from "@mastra/core/storage";
import { createTool } from "@mastra/core/tools";
import { Hono } from "hono";
import { z } from "zod";
import { loadCoreConfig, type PgVectorStore } from "@matrix-agent/core-infra";
import { MatrixEvalsEngine } from "../src/evals/mastra-evals.ts";
import { createUnifiedMastra, registerScorersOnMastra } from "../src/mastra/hub.ts";
import { mountMastraStudioAndAdapter } from "../src/mastra/studio.ts";
import { MatrixMCPHub } from "../src/mcp/mastra-mcp.ts";
import {
  createMatrixObservability,
  MatrixObservability,
  SensitiveDataSpanProcessor,
} from "../src/observability/mastra-observability.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import { MatrixTelemetry } from "../src/telemetry/mastra-telemetry.ts";

/**
 * Deterministic AI SDK v2 mock language model compatible with Mastra Agent `.generate()` and `.stream()`.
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

function createFakePgStore(): PgVectorStore {
  return {
    listWorkflowSnapshots: async () => [],
    loadWorkflowSnapshot: async () => null,
    saveWorkflowSnapshot: async () => {},
    upsertWorkflowSnapshot: async () => {},
    deleteWorkflowSnapshot: async () => {},
    insertTelemetrySpan: async () => {},
    listPersistedTelemetrySpans: async () => [],
    getPersistedTelemetryStats: async () => ({
      totalSpans: 0,
      errorCount: 0,
      avgDurationMs: 0,
      byOperation: {},
    }),
    getSession: async () => null,
    saveEvalRun: async () => {},
    listEvalRuns: async () => [],
  } as unknown as PgVectorStore;
}

describe("Mastra Observability Subsystem (@mastra/core/observability, new Mastra({ observability }), scoreTraces)", () => {
  test("SensitiveDataSpanProcessor redacts secret keys, tokens, and truncates long strings", () => {
    const processor = new SensitiveDataSpanProcessor({ redact: true, maxStringLength: 120 });
    const fakeSpan = {
      input: {
        prompt: "Using key sk-proj-abcdefghijklmnopqrstuvwxyz1234567890 for auth",
        apiKey: "super-secret-api-key",
        nested: {
          password: "my-password",
          authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
        },
      },
      output: "A".repeat(250),
      metadata: {
        token: "secret-token-value",
        safeField: "keep-me",
      },
      errorInfo: {
        message: "Failed with ghp_1234567890abcdefghij1234567890",
      },
    } as unknown as AnySpan;

    const processed = processor.process(fakeSpan)!;
    expect(processed).toBe(fakeSpan);

    const input = processed.input as Record<string, unknown>;
    expect(input.prompt).toContain("[REDACTED]");
    expect(String(input.prompt)).not.toContain("sk-proj-");
    expect(input.apiKey).toBe("[REDACTED]");
    expect((input.nested as Record<string, unknown>).password).toBe("[REDACTED]");
    expect((input.nested as Record<string, unknown>).authorization).toBe("[REDACTED]");

    expect(String(processed.output)).toContain("…[truncated");
    expect((processed.metadata as Record<string, unknown>).token).toBe("[REDACTED]");
    expect((processed.metadata as Record<string, unknown>).safeField).toBe("keep-me");
    expect(processed.errorInfo?.message).toContain("[REDACTED]");
  });

  test("new Mastra({ storage, observability }) captures Agent.generate() spans, persists them, and bridges root span to MatrixTelemetry", async () => {
    const telemetry = new MatrixTelemetry();
    const observability = new MatrixObservability({
      serviceName: "matrix-observability-test",
      telemetry,
    });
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
      model: createMockLanguageModel("Here is a concise answer:\n```ts\nconst ok = true;\n```") as never,
      tools: { echoTool },
    });

    const mastra = new Mastra({
      storage,
      observability,
      agents: { obsTestAgent: agent },
    });

    const result = await mastra.getAgent("obsTestAgent").generate("Explain TypeScript const.");
    expect(result.text).toContain("const ok = true;");

    await observability.flush();

    const listed = await observability.listTraces({ page: 0, perPage: 10 });
    expect(listed.spans.length).toBeGreaterThanOrEqual(1);

    const rootSpanRecord = listed.spans[0]!;
    expect(rootSpanRecord.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(rootSpanRecord.spanType).toBe(SpanType.AGENT_RUN);

    const details = await observability.getTraceDetails(rootSpanRecord.traceId);
    expect(details).not.toBeNull();
    expect(details!.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(details!.spanCount).toBeGreaterThanOrEqual(2);
    const spanTypes = new Set(details!.spans.map((s) => s.spanType));
    expect(spanTypes.has(SpanType.AGENT_RUN)).toBe(true);
    expect(spanTypes.has(SpanType.MODEL_GENERATION)).toBe(true);

    // Hydrated RecordedTrace works via ObservabilityEntrypoint.getRecordedTrace
    const recorded = await mastra.observability.getRecordedTrace({
      traceId: rootSpanRecord.traceId,
    });
    expect(recorded).not.toBeNull();
    expect(recorded!.traceId).toBe(rootSpanRecord.traceId);
    expect(recorded!.rootSpan.type).toBe(SpanType.AGENT_RUN);

    // Root span mirrored to MatrixTelemetry ring buffer
    const telemetrySpans = await telemetry.listSpans(10);
    expect(telemetrySpans.some((s) => s.traceId === rootSpanRecord.traceId)).toBe(true);
  });

  test("sampling strategy NEVER drops spans without persisting to storage", async () => {
    const observability = new MatrixObservability({
      serviceName: "matrix-never-sample",
      sampling: { type: SamplingStrategyType.NEVER },
    });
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

    const listed = await observability.listTraces();
    expect(listed.spans.length).toBe(0);
  });

  test("scoreTraces (batch mode and native __batch-scoring-traces workflow mode) scores captured Agent traces and persists scores", async () => {
    const telemetry = new MatrixTelemetry();
    const observability = new MatrixObservability({
      serviceName: "matrix-score-traces-test",
      telemetry,
    });
    const storage = new InMemoryStore({ id: "obs-score-store" });
    const evalsEngine = new MatrixEvalsEngine({ telemetry });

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

    // Generate two traced runs
    await mastra.getAgent("scorableAgent").generate("How do I declare a constant in TS?");
    await mastra.getAgent("scorableAgent").generate("Show a short TS example.");
    await observability.flush();

    const listed = await observability.listTraces({ page: 0, perPage: 10 });
    expect(listed.spans.length).toBe(2);
    const traceIds = listed.spans.map((s) => s.traceId);

    // 1. Batch mode (`scoreTraceBatch` via MatrixObservability.scoreTraces)
    const batchResult = await observability.scoreTraces({
      scorerId: "matrix-code-block-validity",
      targets: traceIds.map((traceId) => ({ traceId })),
      mode: "batch",
      batchId: "batch-md-check",
    });

    expect(batchResult.mode).toBe("batch");
    expect(batchResult.batchId).toBe("batch-md-check");
    expect(batchResult.scoredCount).toBe(2);
    expect(batchResult.failedCount).toBe(0);
    expect(batchResult.results?.every((r) => r.ok && r.score === 1)).toBe(true);

    // 2. Native Mastra `scoreTraces({ scorerId, targets, mastra })` workflow mode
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

    const persistedScores = await observability.listScoresByTrace(traceIds[0]!);
    const scorerIds = new Set(persistedScores.map((s) => s.scorerId));
    expect(scorerIds.has("matrix-code-block-validity")).toBe(true);
    expect(scorerIds.has("matrix-response-conciseness")).toBe(true);

    // Verify score links were attached onto the trace's root span
    const details = await observability.getTraceDetails(traceIds[0]!);
    expect(details).not.toBeNull();
    const rootSpan = details!.spans.find((s) => s.parentSpanId == null);
    expect(Array.isArray(rootSpan?.links)).toBe(true);
    expect((rootSpan?.links as Array<{ type?: string }>).some((l) => l.type === "score")).toBe(
      true,
    );
  });

  test("REST routes (/api/v1/observability/*) and @mastra/hono (/api/mastra/observability/traces) serve traces and scoreTraces end-to-end", async () => {
    const config = loadCoreConfig({
      OBSERVABILITY_ENABLED: "true",
      OBSERVABILITY_SERVICE_NAME: "matrix-http-obs-test",
      OBSERVABILITY_SAMPLING: "always",
    });
    const fakeStore = createFakePgStore();
    const mcpHub = new MatrixMCPHub({ enableAppleScripts: false });
    const telemetry = new MatrixTelemetry();
    const evalsEngine = new MatrixEvalsEngine({ telemetry });
    const observability = createMatrixObservability({ config, telemetry });

    const mastra = createUnifiedMastra({
      config,
      store: fakeStore,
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
    registerMastraRoutes(app, {
      store: fakeStore,
      workflowEngine: {} as never,
      ragEngine: {} as never,
      networkEngine: {} as never,
      evalsEngine,
      telemetry,
      observability,
    });

    const studioMount = mountMastraStudioAndAdapter(app, { mastra, config });
    await studioMount.ready;

    // Trigger an agent run to produce a trace
    await mastra.getAgent("httpObsAgent").generate("Say something brief.");
    await observability.flush();

    // 1. GET /api/v1/observability/status
    const statusRes = await app.request("/api/v1/observability/status");
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      enabled: boolean;
      serviceName: string;
      storageConnected: boolean;
      exporters: string[];
    };
    expect(statusBody.enabled).toBe(true);
    expect(statusBody.serviceName).toBe("matrix-http-obs-test");
    expect(statusBody.storageConnected).toBe(true);
    expect(statusBody.exporters).toContain("matrix-storage-observability-exporter");

    // 2. GET /api/v1/observability/traces
    const listRes = await app.request("/api/v1/observability/traces?perPage=10");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { spans: Array<{ traceId: string }> };
    expect(listBody.spans.length).toBeGreaterThanOrEqual(1);
    const traceId = listBody.spans[0]!.traceId;

    // 3. GET /api/v1/observability/traces/:traceId
    const traceRes = await app.request(`/api/v1/observability/traces/${traceId}`);
    expect(traceRes.status).toBe(200);
    const traceBody = (await traceRes.json()) as {
      traceId: string;
      spanCount: number;
      traceparent?: string;
    };
    expect(traceBody.traceId).toBe(traceId);
    expect(traceBody.spanCount).toBeGreaterThanOrEqual(1);
    expect(traceBody.traceparent).toBeDefined();

    // 4. POST /api/v1/observability/traces/score
    const scoreRes = await app.request("/api/v1/observability/traces/score", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scorerId: "matrix-response-conciseness",
        targets: [{ traceId }],
        mode: "batch",
      }),
    });
    expect(scoreRes.status).toBe(200);
    const scoreBody = (await scoreRes.json()) as {
      scoredCount: number;
      failedCount: number;
      results: Array<{ ok: boolean; score?: number }>;
    };
    expect(scoreBody.scoredCount).toBe(1);
    expect(scoreBody.failedCount).toBe(0);
    expect(scoreBody.results[0]?.ok).toBe(true);
    expect(typeof scoreBody.results[0]?.score).toBe("number");

    // 5. GET /api/v1/observability/traces/:traceId/scores
    const scoresRes = await app.request(`/api/v1/observability/traces/${traceId}/scores`);
    expect(scoresRes.status).toBe(200);
    const scoresBody = (await scoresRes.json()) as { count: number; scores: Array<{ scorerId: string }> };
    expect(scoresBody.count).toBeGreaterThanOrEqual(1);
    expect(scoresBody.scores.some((s) => s.scorerId === "matrix-response-conciseness")).toBe(true);

    // 6. POST /api/v1/observability/flush
    const flushRes = await app.request("/api/v1/observability/flush", { method: "POST" });
    expect(flushRes.status).toBe(200);

    // 7. Mastra Hono adapter (`/api/mastra/observability/traces`) serves the exact same trace
    const mastraObsRes = await app.request("/api/mastra/observability/traces");
    expect(mastraObsRes.status).toBe(200);
    const mastraObsBody = (await mastraObsRes.json()) as {
      spans?: Array<{ traceId: string }>;
    };
    expect(mastraObsBody.spans?.some((s) => s.traceId === traceId)).toBe(true);
  });
});
