import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import { MockLanguageModelV2 } from "ai/test";
import { Hono } from "hono";
import { MatrixDurableLoopEngine } from "../src/durable/mastra-durable-loop.ts";
import {
  BrowserContextProcessor,
  Harness,
  MastraBrowser,
  MatrixMacOSBrowser,
  MatrixMastraHarnessEngine,
} from "../src/harness/mastra-harness.ts";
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

  test("MatrixMastraHarnessEngine instantiates Chat Mode Harness, MastraBrowser, BrowserContextProcessor, and opt-in coding agent", async () => {
    const openedUrls: Array<{ url: string; browserApp?: string }> = [];
    const storage = new InMemoryStore({ id: "harness-test-store" });
    const mastra = new Mastra({ storage });

    const harnessEngine = new MatrixMastraHarnessEngine({
      basePath: process.cwd(),
      mastra,
      storage,
      openExternalUrl: async (url, browserApp) => {
        openedUrls.push({ url, browserApp });
      },
    });

    // Concrete MastraBrowser instance + BrowserContextProcessor
    const browser = harnessEngine.getBrowser();
    expect(browser).toBeInstanceOf(MastraBrowser);
    expect(browser).toBeInstanceOf(MatrixMacOSBrowser);
    expect(harnessEngine.getBrowserContextProcessor()).toBeInstanceOf(BrowserContextProcessor);

    // Navigate updates thread-scoped browser state and delegates to host opener
    const nav = await browser.navigate({
      url: "https://mastra.ai/docs",
      title: "Mastra Docs",
      threadId: "chat-session-1",
      browserApp: "Google Chrome",
    });
    expect(nav.url).toBe("https://mastra.ai/docs");
    expect(nav.tabCount).toBe(1);
    expect(nav.openedInHost).toBe(true);
    expect(openedUrls).toEqual([{ url: "https://mastra.ai/docs", browserApp: "Google Chrome" }]);
    expect(await browser.getCurrentUrl("chat-session-1")).toBe("https://mastra.ai/docs");

    // BrowserContextProcessor injects browser system context from RequestContext
    const reqCtx = new RequestContext();
    reqCtx.set("browser", harnessEngine.buildBrowserContext("chat-session-1"));
    const procResult = harnessEngine.getBrowserContextProcessor().processInput({
      messages: [],
      systemMessages: [],
      requestContext: reqCtx,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    expect("systemMessages" in procResult).toBe(true);
    if ("systemMessages" in procResult) {
      expect(
        procResult.systemMessages.some((m) => String(m.content).includes("matrix-macos-browser")),
      ).toBe(true);
    }

    // Bind Chat Agent -> instantiates real Mastra Harness (AgentController)
    const chatAgent = new Agent({
      id: "matrix-chat-test",
      name: "Matrix Chat Test",
      instructions: "Be concise.",
      model: makeMockModel("Hello from Chat Harness"),
      browser,
    });
    mastra.addAgent(chatAgent, "matrixChat");

    const boundHarness = harnessEngine.bindChatAgent(chatAgent, mastra);
    expect(boundHarness).toBeInstanceOf(Harness);
    expect(harnessEngine.getHarness()).toBe(boundHarness);

    // Materialize live Chat Harness session and switch mode (chat -> plan)
    await harnessEngine.syncChatTurn("chat-session-1", "chat-session-1");
    const switched = await harnessEngine.switchSessionMode("chat-session-1", "plan");
    expect(switched.modeId).toBe("plan");

    const status = harnessEngine.getStatus();
    expect(status.harness.bound).toBe(true);
    expect(status.harness.initialized).toBe(true);
    expect(status.harness.activeSessions).toContain("chat-session-1");
    expect(status.browser.provider).toBe("matrix-macos-browser");
    expect(status.browser.tools).toContain("browser_navigate");

    // Clean up session
    const deleted = await harnessEngine.deleteChatSession("chat-session-1");
    expect(deleted).toBe(true);

    // Existing harness tools, viewport helper, and opt-in coding agent
    const tools = harnessEngine.getHarnessTools();
    expect(Object.keys(tools)).toContain("taskWriteTool");
    expect(Object.keys(tools)).toContain("submitPlanTool");

    const viewport = harnessEngine.resolveBrowserViewport(1280, 720);
    expect(viewport.width).toBe(1280);
    expect(viewport.height).toBe(720);

    const codingAgent = harnessEngine.createOptInCodingAgent({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      model: makeMockModel("ok") as any,
    });
    expect(codingAgent.id).toBe("matrix-mastra-coding-agent");
  });

  test("Extended REST routes serve durable, orchestration, semantic, and harness/browser endpoints", async () => {
    const storage = new InMemoryStore({ id: "routes-test-store" });
    const mastra = new Mastra({ storage });
    const durableLoopEngine = new MatrixDurableLoopEngine({ mastra });
    const orchestrationEngine = new MatrixOrchestrationEngine({ mastra });
    const semanticEngine = new MatrixSemanticEngine({ mastra });
    const harnessEngine = new MatrixMastraHarnessEngine({ mastra, storage });
    const chatAgent = new Agent({
      id: "routes-chat-agent",
      name: "Routes Chat Agent",
      instructions: "Be concise.",
      model: makeMockModel("ok"),
      browser: harnessEngine.getBrowser(),
    });
    harnessEngine.bindChatAgent(chatAgent, mastra);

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
      const harnessJson = (await harnessRes.json()) as {
        harness: { bound: boolean };
        browser: { provider: string };
      };
      expect(harnessJson.harness.bound).toBe(true);
      expect(harnessJson.browser.provider).toBe("matrix-macos-browser");

      // Create a Harness session and switch its mode via REST
      const createSessionRes = await app.request("/api/mastra/matrix/harness/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: "rest-chat-1" }),
      });
      expect(createSessionRes.status).toBe(201);
      const createSessionJson = (await createSessionRes.json()) as {
        sessionId: string;
        resourceId: string;
      };
      expect(createSessionJson.resourceId).toBe("matrix-chat");

      const switchModeRes = await app.request("/api/mastra/matrix/harness/sessions/rest-chat-1/mode", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ modeId: "plan" }),
      });
      expect(switchModeRes.status).toBe(200);
      const modeJson = (await switchModeRes.json()) as { modeId: string };
      expect(modeJson.modeId).toBe("plan");

      // Navigate, inspect state, and close MastraBrowser via REST
      const navRes = await app.request("/api/mastra/matrix/harness/browser/navigate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          url: "https://example.com",
          title: "Example",
          threadId: "rest-chat-1",
        }),
      });
      expect(navRes.status).toBe(200);

      const stateRes = await app.request(
        "/api/mastra/matrix/harness/browser/state?threadId=rest-chat-1",
      );
      expect(stateRes.status).toBe(200);
      const stateJson = (await stateRes.json()) as { currentUrl: string; tabs: unknown[] };
      expect(stateJson.currentUrl).toBe("https://example.com/");
      expect(stateJson.tabs.length).toBe(1);

      const closeRes = await app.request("/api/mastra/matrix/harness/browser/close", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ threadId: "rest-chat-1" }),
      });
      expect(closeRes.status).toBe(200);
    } finally {
      orchestrationEngine.dispose();
    }
  });

  test("Chat Mode Harness syncChatTurn aligns thread resourceId with Agent memory stream", async () => {
    const storage = new InMemoryStore({ id: "harness-memory-align-store" });
    const memory = new Memory({
      storage: storage as unknown as NonNullable<ConstructorParameters<typeof Memory>[0]>["storage"],
    });
    const mastra = new Mastra({ storage });
    const resourceId = "matrix-chat";

    const harnessEngine = new MatrixMastraHarnessEngine({
      mastra,
      storage,
      memory: memory as unknown as NonNullable<
        ConstructorParameters<typeof MatrixMastraHarnessEngine>[0]
      >["memory"],
      resourceId,
    });

    const chatAgent = new Agent({
      id: "matrix-chat-align-test",
      name: "Matrix Chat Align Test",
      instructions: "Be concise.",
      model: makeMockModel("Aligned reply"),
      memory: memory as unknown as NonNullable<ConstructorParameters<typeof Agent>[0]>["memory"],
      browser: harnessEngine.getBrowser(),
    });
    mastra.addAgent(chatAgent, "matrixChat");
    harnessEngine.bindChatAgent(chatAgent, mastra);

    const threadId = "98cd96a2-8890-426e-8890-e6aa042fc6d8";
    await harnessEngine.syncChatTurn(threadId, threadId, resourceId);

    const stream = await chatAgent.stream("Hello", {
      memory: {
        thread: { id: threadId, title: "Test Chat" },
        resource: resourceId,
      },
    });
    const reply = await stream.text;
    expect(reply).toContain("Aligned reply");
  });
});
