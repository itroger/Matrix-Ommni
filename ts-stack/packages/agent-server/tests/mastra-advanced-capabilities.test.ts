import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { InMemoryStore } from "@mastra/core/storage";
import { MockLanguageModelV2 } from "ai/test";
import { Hono } from "hono";
import { MatrixDurableLoopEngine } from "../src/durable/mastra-durable-loop.ts";
import { MatrixMastraHarnessEngine } from "../src/harness/mastra-harness.ts";
import {
  AvailableHooks,
  MatrixOrchestrationEngine,
  executeHook,
} from "../src/orchestration/mastra-orchestration.ts";
import { registerMastraExtendedRoutes } from "../src/routes/mastra-extended-routes.ts";
import { MatrixSemanticEngine } from "../src/semantic/mastra-semantic.ts";

function makeMockModel(reply = "Durable mock reply") {
  return new MockLanguageModelV2({
    doGenerate: async () => ({
      content: [{ type: "text", text: reply }],
      finishReason: "stop",
      usage: { inputTokens: 8, outputTokens: 12, totalTokens: 20 },
      warnings: [],
    }),
    doStream: async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "t-1" });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: reply });
          controller.enqueue({ type: "text-end", id: "t-1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 8, outputTokens: 12, totalTokens: 20 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  });
}

describe("Mastra Advanced Capabilities (Durable/Loop, Orchestration, Semantic, Harness)", () => {
  test("MatrixDurableLoopEngine wraps registered agents with DurableAgent and streams durably", async () => {
    const echoAgent = new Agent({
      id: "durable-echo",
      name: "Durable Echo",
      instructions: "Be concise.",
      model: makeMockModel("Hello from DurableAgent"),
    });
    const mastra = new Mastra({
      storage: new InMemoryStore({ id: "durable-test-store" }),
      agents: { "durable-echo": echoAgent },
    });

    const engine = new MatrixDurableLoopEngine({ mastra });
    const res = await engine.runDurable("durable-echo", "hi");
    expect(res.agentId).toBe("durable-echo");
    expect(res.text).toContain("Hello from DurableAgent");
    expect(engine.getStatus().durableAgents).toContain("durable-echo");
  });

  test("MatrixOrchestrationEngine handles Signals, Hooks, Notifications, and Workflow Builder", async () => {
    const mastra = new Mastra({
      storage: new InMemoryStore({ id: "orch-test-store" }),
    });
    const orch = new MatrixOrchestrationEngine({ mastra });
    try {
      // Signals
      const sig = orch.emitSignal({
        source: "test-suite",
        content: "Build completed",
      });
      expect(sig).toBeDefined();
      expect(orch.listSignals(10).length).toBe(1);

      // Hooks
      executeHook(AvailableHooks.ON_SCORER_RUN, {
        scorer: { id: "conciseness", name: "conciseness" },
        score: 0.95,
        entity: { id: "matrixChat" },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      await new Promise((r) => setTimeout(r, 20));
      const hookEvents = orch.listHookEvents(10);
      expect(hookEvents.length).toBeGreaterThanOrEqual(1);
      expect(hookEvents[0]?.scorerId).toBe("conciseness");

      // Notifications
      const created = await orch.createNotification({
        threadId: "thread-1",
        resourceId: "matrix-user",
        content: "Daily briefing ready",
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      expect(created.id).toBeTruthy();
      const listed = await orch.listNotifications("thread-1");
      expect(listed.some((n) => n.id === created.id)).toBe(true);
      expect(orch.getNotificationInboxTool()).toBeDefined();

      expect(orch.getStatus().engines).toContain("@mastra/core/signals");
    } finally {
      orch.dispose();
    }
  });

  test("MatrixSemanticEngine evaluates predicates, inspects reasoning levels, and resolves storage domains", async () => {
    const mastra = new Mastra({
      storage: new InMemoryStore({ id: "sem-test-store" }),
    });
    const sem = new MatrixSemanticEngine({ mastra });

    const predEval = sem.evaluatePredicate(
      {
        op: "and",
        args: [
          { op: "eq", left: { path: "user.role" }, right: { literal: "admin" } },
          { op: "gt", left: { path: "metrics.score" }, right: { literal: 0.8 } },
        ],
      },
      { user: { role: "admin" }, metrics: { score: 0.92 } },
      ["user", "metrics"],
    );
    expect(predEval.valid).toBe(true);
    expect(predEval.result).toBe(true);
    expect(predEval.invalidPaths).toEqual([]);

    const reasoning = sem.inspectModelReasoning("anthropic", "claude-sonnet-4-5");
    expect(reasoning.allLevels.length).toBeGreaterThan(0);

    const domains = await sem.getStorageDomains();
    expect(domains.agents).toBeDefined();
    expect(domains.promptBlocks).toBeDefined();
    expect(domains.skills).toBeDefined();
    expect(domains.mcpClients).toBeDefined();
    expect(sem.getKnowledge().id).toBe("matrix-knowledge");
  });

  test("MatrixMastraHarnessEngine exposes opt-in coding agent, harness tools, and browser viewport helpers", () => {
    const harness = new MatrixMastraHarnessEngine({ basePath: process.cwd() });
    const tools = harness.getHarnessTools();
    expect(Object.keys(tools)).toContain("taskWriteTool");
    expect(Object.keys(tools)).toContain("submitPlanTool");

    const viewport = harness.resolveBrowserViewport(1280, 720);
    expect(viewport.width).toBe(1280);
    expect(viewport.height).toBe(720);

    const codingAgent = harness.createOptInCodingAgent({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      model: makeMockModel("ok") as any,
    });
    expect(codingAgent.id).toBe("matrix-mastra-coding-agent");
  });

  test("Extended REST routes serve durable, orchestration, semantic, and harness endpoints", async () => {
    const mastra = new Mastra({
      storage: new InMemoryStore({ id: "routes-test-store" }),
    });
    const durableLoopEngine = new MatrixDurableLoopEngine({ mastra });
    const orchestrationEngine = new MatrixOrchestrationEngine({ mastra });
    const semanticEngine = new MatrixSemanticEngine({ mastra });
    const harnessEngine = new MatrixMastraHarnessEngine();

    const app = new Hono();
    registerMastraExtendedRoutes(app, "/api/mastra/matrix", {
      durableLoopEngine,
      orchestrationEngine,
      semanticEngine,
      harnessEngine,
    });

    try {
      const durableStatus = await app.request("/api/mastra/matrix/durable/status");
      expect(durableStatus.status).toBe(200);

      const sigRes = await app.request("/api/mastra/matrix/orchestration/signals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "api", content: "ping" }),
      });
      expect(sigRes.status).toBe(201);

      const predRes = await app.request("/api/mastra/matrix/semantic/predicate/evaluate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          predicate: { op: "eq", left: { path: "env" }, right: { literal: "prod" } },
          context: { env: "prod" },
        }),
      });
      expect(predRes.status).toBe(200);
      const predJson = (await predRes.json()) as { result: boolean };
      expect(predJson.result).toBe(true);

      const harnessRes = await app.request("/api/mastra/matrix/harness/status");
      expect(harnessRes.status).toBe(200);
    } finally {
      orchestrationEngine.dispose();
    }
  });
});
