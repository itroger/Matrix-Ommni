import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { MastraChatEngine } from "../src/engines/mastra-engine.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import { z } from "zod";

interface MockCallRecord {
  modelId: string;
  promptText: string;
  toolNames: string[];
}

function createMockLanguageModel(
  modelId: string,
  responder: (promptText: string, callIndex: number) => string,
  records: MockCallRecord[],
) {
  let callIndex = 0;

  const extractPromptText = (params: any) => JSON.stringify(params?.prompt ?? "");
  const extractToolNames = (params: any): string[] =>
    Array.isArray(params?.tools) ? params.tools.map((t: any) => String(t?.name ?? "")) : [];

  return {
    specificationVersion: "v2" as const,
    provider: "test-provider",
    modelId,
    supportedUrls: {},
    async doGenerate(params: any) {
      const promptText = extractPromptText(params);
      records.push({ modelId, promptText, toolNames: extractToolNames(params) });
      const text = responder(promptText, callIndex++);
      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 14, outputTokens: 22, totalTokens: 36 },
        warnings: [],
      };
    },
    async doStream(params: any) {
      const promptText = extractPromptText(params);
      records.push({ modelId, promptText, toolNames: extractToolNames(params) });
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
            usage: { inputTokens: 16, outputTokens: 28, totalTokens: 44 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

function createTestHarness(options?: {
  localResponse?: (promptText: string, callIndex: number) => string;
  cloudResponse?: (promptText: string, callIndex: number) => string;
  vlmResponse?: (promptText: string, callIndex: number) => string;
}) {
  const config = loadCoreConfig({
    MLX_VLM_MODEL: "flux3-pup-vlm",
    MLX_VLM_AUTO_IMAGE: "true",
    MLX_TIMEOUT_MS: "15000",
  });

  const records: MockCallRecord[] = [];
  const localModel = createMockLanguageModel(
    "local-qwen",
    options?.localResponse ?? (() => "local reply"),
    records,
  );
  const cloudModel = createMockLanguageModel(
    "deepseek-chat",
    options?.cloudResponse ?? (() => "cloud reply"),
    records,
  );
  const vlmModel = createMockLanguageModel(
    "flux3-pup-vlm",
    options?.vlmResponse ?? (() => "A serene mountain lake at sunrise"),
    records,
  );

  let activeGuards = 0;
  let guardCalls = 0;
  const appendedMessages: Array<Record<string, unknown>> = [];
  const mcpInvocations: Array<{ toolName: string; args: Record<string, unknown> }> = [];

  const memory = new Memory({
    storage: new InMemoryStore(),
    options: {
      lastMessages: 20,
      workingMemory: {
        enabled: true,
        scope: "resource",
        template: "# User Profile\n- **Name**:",
      },
    },
  });

  const modelRouter = {
    resolve(tier: ModelTier, _mode: string, localModelId?: string) {
      if (localModelId === config.MLX_VLM_MODEL) {
        return {
          tier,
          provider: "mlx-vlm",
          modelId: config.MLX_VLM_MODEL,
          isLocal: true,
          model: vlmModel,
        };
      }
      if (tier === "cloud-fast" || tier === "cloud-reasoning") {
        return {
          tier,
          provider: "deepseek",
          modelId: "deepseek-chat",
          isLocal: false,
          model: cloudModel,
        };
      }
      return {
        tier,
        provider: "mlx",
        modelId: localModelId ?? "local-qwen",
        isLocal: true,
        model: localModel,
      };
    },
    resolveVision() {
      return {
        tier: "local" as ModelTier,
        provider: "mlx-vlm",
        modelId: config.MLX_VLM_MODEL,
        isLocal: true,
        model: vlmModel,
      };
    },
    async checkLocalVLMHealth() {
      return { ok: true };
    },
    async executeWithGuard<T>(_resolved: unknown, _label: string, fn: () => Promise<T>) {
      guardCalls++;
      activeGuards++;
      try {
        return await fn();
      } finally {
        activeGuards--;
      }
    },
  };

  const memoryEngine = {
    getMemory: () => memory,
    buildInputProcessors: () => [],
    getMemoryCallOptions: (session: Pick<Session, "id" | "title" | "mode" | "workspacePath">) => ({
      thread: { id: session.id, title: session.title },
      resource: "matrix-test-user",
    }),
    saveContextNote: async () => ({ id: "note-1" }),
    recallSemantic: async () => [],
  };

  const mcpHub = {
    getMastraMCPServers: () => ({}),
    listTools: () => [],
    getTool: () => undefined,
    getMastraTool: () => undefined,
    invokeTool: async (toolName: string, args: Record<string, unknown>) => {
      mcpInvocations.push({ toolName, args });
      return { ok: true, path: "/tmp/generated.png" };
    },
  };

  const sessions = new Map<string, Session>();
  const store = {
    appendMessage: async (msg: Record<string, unknown>) => {
      appendedMessages.push(msg);
      return { id: crypto.randomUUID(), ...msg };
    },
    getSession: async (id: string) => sessions.get(id) ?? null,
  };

  const bus = new SSEEventBus();

  const engine = new MastraChatEngine({
    config,
    modelRouter: modelRouter as any,
    localModels: { ensureLoaded: async () => {} } as any,
    vlmModels: { ensureLoaded: async () => {} } as any,
    store: store as any,
    memoryEngine: memoryEngine as any,
    mcpHub: mcpHub as any,
    approvalGate: { requireApproval: async () => ({ approved: true }) } as any,
    memoryBridge: { getPromptContext: async () => "" } as any,
    bus,
  });

  return {
    engine,
    records,
    appendedMessages,
    mcpInvocations,
    sessions,
    store,
    getGuardStats: () => ({ activeGuards, guardCalls }),
  };
}

function makeSession(id = "session-1", modelTier: ModelTier = "local"): Session {
  const now = new Date().toISOString();
  return {
    id,
    title: "Test Session",
    mode: "chat",
    workspacePath: "/tmp/workspace",
    modelTier,
    createdAt: now,
    updatedAt: now,
  };
}

describe("MastraChatEngine singleton Mastra + RequestContext", () => {
  test("reuses the same Mastra and Agent singletons across turns while resolving per-turn RequestContext dynamically", async () => {
    const { engine, records, mcpInvocations } = createTestHarness();
    const mastraBefore = engine.getMastra();
    const agentBefore = engine.getChatAgent();

    const session = makeSession("session-singleton-1", "local");

    // Turn 1: local model with activeApp context
    const turn1: SendMessageRequest = {
      content: "Hello local",
      platform: "cli",
      modelTier: "local",
      context: { activeApp: "Xcode", selectedText: "struct App {}" },
    };
    await engine.handleMessage(session, turn1, "msg-1");

    // Turn 2: cloud model without activeApp context
    const turn2: SendMessageRequest = {
      content: "Hello cloud",
      platform: "cli",
      modelTier: "cloud-fast",
    };
    await engine.handleMessage(session, turn2, "msg-2");

    // Turn 3: PUP auto-image mode (no tools, captioner instructions)
    const turn3: SendMessageRequest = {
      content: "draw a lake",
      platform: "cli",
      modelTier: "local",
      localModelId: "flux3-pup-vlm",
    };
    await engine.handleMessage(session, turn3, "msg-3");

    // Exact same Mastra & Agent instances reused across every turn
    expect(engine.getMastra()).toBe(mastraBefore);
    expect(engine.getChatAgent()).toBe(agentBefore);

    // Three turns routed to three distinct models via RequestContext
    expect(records).toHaveLength(3);
    expect(records[0]!.modelId).toBe("local-qwen");
    expect(records[0]!.promptText).toContain("Xcode");
    expect(records[0]!.toolNames).toContain("memory_save_fact");

    expect(records[1]!.modelId).toBe("deepseek-chat");
    expect(records[1]!.promptText).not.toContain("Xcode");
    expect(records[1]!.toolNames).toContain("memory_save_fact");

    expect(records[2]!.modelId).toBe("flux3-pup-vlm");
    expect(records[2]!.promptText).toContain("FLUX 3 Klein prompt upsampler");
    expect(records[2]!.toolNames).toHaveLength(0);
    expect(mcpInvocations).toEqual([
      {
        toolName: "image.generate",
        args: { prompt: "A serene mountain lake at sunrise", upsample: false },
      },
    ]);
  });
});

describe("MastraChatEngine Zod structured output (generateStructured / streamStructured)", () => {
  const TaskPlanSchema = z.object({
    title: z.string(),
    priority: z.enum(["low", "medium", "high"]),
    steps: z.array(z.string()).min(1),
  });

  test("generateStructured validates and returns typed Zod output via singleton Mastra", async () => {
    const { engine, getGuardStats } = createTestHarness({
      localResponse: () =>
        JSON.stringify({
          title: "Refactor Mastra Engine",
          priority: "high",
          steps: ["Reuse singleton Mastra", "Expose structured output"],
        }),
    });
    const mastraBefore = engine.getMastra();

    const result = await engine.generateStructured({
      prompt: "Plan the Mastra engine refactor",
      output: TaskPlanSchema,
      jsonPromptInjection: true,
    });

    expect(engine.getMastra()).toBe(mastraBefore);
    expect(result.object).toEqual({
      title: "Refactor Mastra Engine",
      priority: "high",
      steps: ["Reuse singleton Mastra", "Expose structured output"],
    });
    expect(result.modelId).toBe("local-qwen");
    expect(result.provider).toBe("mlx");
    expect(result.usage).toEqual({ promptTokens: 14, completionTokens: 22 });
    expect(getGuardStats()).toEqual({ activeGuards: 0, guardCalls: 1 });
  });

  test("generateStructured supports fallback errorStrategy when model output violates Zod schema", async () => {
    const { engine } = createTestHarness({
      localResponse: () => "not valid json at all",
    });

    const fallback = {
      title: "Fallback Plan",
      priority: "low" as const,
      steps: ["Retry manually"],
    };

    const result = await engine.generateStructured({
      prompt: "Return structured plan",
      output: TaskPlanSchema,
      jsonPromptInjection: true,
      errorStrategy: "fallback",
      fallbackValue: fallback,
    });

    expect(result.object).toEqual(fallback);
  });

  test("streamStructured streams partial objects and resolves validated final Zod object", async () => {
    const { engine, getGuardStats } = createTestHarness({
      localResponse: () =>
        JSON.stringify({
          title: "Streamed Plan",
          priority: "medium",
          steps: ["Step A", "Step B"],
        }),
    });

    const handle = await engine.streamStructured({
      prompt: "Stream a plan",
      output: TaskPlanSchema,
      jsonPromptInjection: true,
    });

    const partials: Array<Partial<z.infer<typeof TaskPlanSchema>>> = [];
    for await (const partial of handle.objectStream) {
      partials.push(partial);
    }

    const finalObj = await handle.object;
    const usage = await handle.usage;

    expect(partials.length).toBeGreaterThan(0);
    expect(finalObj).toEqual({
      title: "Streamed Plan",
      priority: "medium",
      steps: ["Step A", "Step B"],
    });
    expect(usage).toEqual({ promptTokens: 16, completionTokens: 28 });

    // Give microtasks a tick to finish releasing the guard
    await new Promise((r) => setTimeout(r, 10));
    expect(getGuardStats()).toEqual({ activeGuards: 0, guardCalls: 1 });
  });
});

describe("Mastra structured output HTTP routes (/api/v1/agent/generate & /api/v1/agent/stream)", () => {
  function createRouteApp() {
    const harness = createTestHarness({
      localResponse: () => JSON.stringify({ summary: "All green", confidence: 0.92 }),
    });
    const app = new Hono();
    registerMastraRoutes(app, {
      store: harness.store as any,
      mastraEngine: harness.engine,
      workflowEngine: {} as any,
      ragEngine: {} as any,
      networkEngine: {} as any,
      evalsEngine: {} as any,
      telemetry: {} as any,
    });
    return { app, harness };
  }

  test("POST /api/v1/agent/generate returns structured JSON validated against outputSchema", async () => {
    const { app } = createRouteApp();
    const res = await app.request("/api/v1/agent/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Summarize build health",
        outputSchema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            confidence: { type: "number" },
          },
          required: ["summary", "confidence"],
        },
        jsonPromptInjection: true,
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.object).toEqual({ summary: "All green", confidence: 0.92 });
    expect(body.modelId).toBe("local-qwen");
  });

  test("POST /api/v1/agent/generate returns 400 on invalid payload and 404 on unknown sessionId", async () => {
    const { app } = createRouteApp();

    const badRes = await app.request("/api/v1/agent/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "" }),
    });
    expect(badRes.status).toBe(400);

    const missingSessionRes = await app.request("/api/v1/agent/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Hello",
        outputSchema: { type: "object" },
        sessionId: "non-existent",
      }),
    });
    expect(missingSessionRes.status).toBe(404);
  });

  test("POST /api/v1/agent/stream emits object-delta and object-complete SSE events", async () => {
    const { app } = createRouteApp();
    const res = await app.request("/api/v1/agent/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt: "Stream build health",
        outputSchema: {
          type: "object",
          properties: {
            summary: { type: "string" },
            confidence: { type: "number" },
          },
          required: ["summary", "confidence"],
        },
        jsonPromptInjection: true,
      }),
    });

    expect(res.status).toBe(200);
    const rawSse = await res.text();
    expect(rawSse).toContain("event: object-delta");
    expect(rawSse).toContain("event: object-complete");
    expect(rawSse).toContain('"summary":"All green"');
    expect(rawSse).toContain('"confidence":0.92');
  });
});
