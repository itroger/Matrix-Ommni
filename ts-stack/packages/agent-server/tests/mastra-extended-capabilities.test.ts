import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { createScorer } from "@mastra/core/evals";
import { InMemoryStore } from "@mastra/core/storage";
import { Hono } from "hono";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { MatrixA2AHub, parseA2APeersEnv } from "../src/a2a/mastra-a2a.ts";
import { MatrixMastraAuthProvider } from "../src/auth/mastra-auth.ts";
import {
  createMatrixBackgroundTasksConfig,
  MatrixBackgroundTasksEngine,
} from "../src/background-tasks/mastra-background-tasks.ts";
import {
  MatrixChannelsEngine,
  MatrixWebhookChannelProvider,
} from "../src/channels/mastra-channels.ts";
import { MatrixDatasetsEngine } from "../src/datasets/mastra-datasets.ts";
import { createMatrixMastraLogger } from "../src/logger/mastra-logger.ts";
import {
  createOmStreamTransform,
  MatrixOmEventTracker,
} from "../src/memory/mastra-om-events.ts";
import { registerMastraExtendedRoutes } from "../src/routes/mastra-extended-routes.ts";
import {
  createMatrixSchedulesConfig,
  MatrixSchedulesEngine,
} from "../src/schedules/mastra-schedules.ts";
import { MatrixEventedWorkflowsEngine } from "../src/workflows/mastra-evented-workflows.ts";

/**
 * Deterministic mock AI SDK v2 language model so Agent / Dataset Experiments /
 * Channels / A2A tests run fast and offline without external LLM calls.
 */
function createMockLanguageModel(prefix = "MockReply") {
  return {
    specificationVersion: "v2" as const,
    provider: "mock-test",
    modelId: "mock-test-model",
    supportedUrls: {},
    async doGenerate(options: { prompt?: unknown }) {
      const promptStr = JSON.stringify(options?.prompt ?? "");
      const text = `${prefix}: ${promptStr.slice(0, 80)}`;
      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 8, outputTokens: 12, totalTokens: 20 },
        warnings: [],
      };
    },
    async doStream() {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "text-start", id: "t1" });
          controller.enqueue({ type: "text-delta", id: "t1", delta: `${prefix}: ` });
          controller.enqueue({ type: "text-delta", id: "t1", delta: "streamed-ok" });
          controller.enqueue({ type: "text-end", id: "t1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

function createTestHarness() {
  const config = loadCoreConfig({
    OMNI_AUTH_TOKEN: "test-secret-token-1234",
    MASTRA_LOG_LEVEL: "debug",
    MASTRA_SCHEDULER_ENABLED: "false",
  });
  const storage = new InMemoryStore({ id: "test-extended-storage" });
  const loggerBundle = createMatrixMastraLogger(config);
  const authProvider = new MatrixMastraAuthProvider({
    token: "test-secret-token-1234",
    enabled: true,
    resourceId: "operator-test",
  });
  const channelProvider = new MatrixWebhookChannelProvider();
  const { schedulesConfig, lifecycleLog } = createMatrixSchedulesConfig();

  const echoAgent = new Agent({
    id: "echoAgent",
    name: "Echo Agent",
    description: "Deterministic test agent for Mastra extended capabilities.",
    instructions: "Always respond concisely.",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    model: createMockLanguageModel("Echo") as any,
  });

  const nonEmptyScorer = createScorer({
    id: "non-empty-scorer",
    description: "Scores 1 when output is non-empty, 0 otherwise.",
  }).generateScore(({ run }) => {
    const out = typeof run.output === "string" ? run.output : JSON.stringify(run.output ?? "");
    return out.trim().length > 0 ? 1 : 0;
  });

  const mastra = new Mastra({
    storage,
    logger: loggerBundle.logger,
    loggerOptions: loggerBundle.loggerOptions,
    agents: { echoAgent },
    scorers: { nonEmptyScorer },
    backgroundTasks: createMatrixBackgroundTasksConfig(config),
    schedules: schedulesConfig,
    channels: { [channelProvider.id]: channelProvider },
    server: { auth: authProvider },
  });

  const datasetsEngine = new MatrixDatasetsEngine({ mastra });
  const schedulesEngine = new MatrixSchedulesEngine({
    mastra,
    config,
    lifecycleLog,
  });
  const backgroundTasksEngine = new MatrixBackgroundTasksEngine({ mastra, config });
  const eventedWorkflowsEngine = new MatrixEventedWorkflowsEngine({ mastra });
  const channelsEngine = new MatrixChannelsEngine({
    mastra,
    defaultProvider: channelProvider,
  });
  const a2aHub = new MatrixA2AHub({ mastra, config });

  const app = new Hono();
  registerMastraExtendedRoutes(app, {
    datasetsEngine,
    schedulesEngine,
    backgroundTasksEngine,
    eventedWorkflowsEngine,
    channelsEngine,
    authProvider,
    loggerBundle,
    a2aHub,
  });

  return {
    app,
    config,
    mastra,
    datasetsEngine,
    schedulesEngine,
    backgroundTasksEngine,
    eventedWorkflowsEngine,
    channelsEngine,
    authProvider,
    loggerBundle,
    a2aHub,
  };
}

describe("Observational Memory (@mastra/core/memory/om-events)", () => {
  test("translates data-om-* chunks via omEventFromChunk and tracks thread state", async () => {
    const tracker = new MatrixOmEventTracker();
    const received: string[] = [];
    const unsubscribe = tracker.subscribe((rec) => received.push(rec.event.type));

    const statusEv = tracker.processChunk(
      {
        type: "data-om-status",
        data: {
          recordId: "rec-1",
          threadId: "thread-om-1",
          stepNumber: 2,
          generationCount: 1,
          windows: {
            active: {
              messages: { tokens: 1200, threshold: 30000 },
              observations: { tokens: 450, threshold: 40000 },
            },
            buffered: {
              observations: {
                status: "idle",
                chunks: 0,
                messageTokens: 0,
                projectedMessageRemoval: 0,
                observationTokens: 0,
              },
              reflection: {
                status: "idle",
                inputObservationTokens: 0,
                observationTokens: 0,
              },
            },
          },
        },
      },
      "thread-om-1",
    );
    expect(statusEv?.type).toBe("om_status");

    const startEv = tracker.processChunk(
      {
        type: "data-om-observation-start",
        data: {
          cycleId: "cyc-1",
          operationType: "observation",
          tokensToObserve: 850,
        },
      },
      "thread-om-1",
    );
    expect(startEv?.type).toBe("om_observation_start");

    const endEv = tracker.processChunk(
      {
        type: "data-om-observation-end",
        data: {
          cycleId: "cyc-1",
          operationType: "observation",
          durationMs: 42,
          tokensObserved: 850,
          observationTokens: 210,
          observations: "- User prefers TypeScript + Bun.",
          currentTask: "Integrate Mastra OM events",
        },
      },
      "thread-om-1",
    );
    expect(endEv?.type).toBe("om_observation_end");

    // Non-OM chunks are safely ignored
    expect(tracker.processChunk({ type: "text-delta", payload: { text: "hi" } })).toBeUndefined();

    const state = tracker.getThreadState("thread-om-1");
    expect(state?.observationCount).toBe(1);
    expect(state?.lastObservations).toContain("TypeScript");
    expect(state?.currentTask).toBe("Integrate Mastra OM events");
    expect(received).toEqual(["om_status", "om_observation_start", "om_observation_end"]);

    // Verify TransformStream pass-through
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue({
          type: "data-om-observation-start",
          data: { cycleId: "cyc-2", operationType: "reflection", tokensToObserve: 500 },
        });
        controller.enqueue({ type: "text-delta", payload: { text: "hello" } });
        controller.close();
      },
    });
    const out: unknown[] = [];
    const reader = source
      .pipeThrough(createOmStreamTransform(tracker, { threadId: "thread-om-1" }))
      .getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
    }
    expect(out.length).toBe(2);
    expect(tracker.getSnapshot("thread-om-1").byType.om_reflection_start).toBe(1);

    unsubscribe();
  });
});

describe("Datasets & Experiments (@mastra/core/datasets)", () => {
  test("supports dataset CRUD, JSONL import, snapshots, experiments, and comparison", async () => {
    const { app, datasetsEngine } = createTestHarness();

    // Create dataset via REST
    const createRes = await app.request("/api/v1/datasets", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "qa-golden-set",
        description: "Golden Q&A dataset",
        targetType: "agent",
        targetIds: ["echoAgent"],
      }),
    });
    expect(createRes.status).toBe(201);
    const { dataset } = (await createRes.json()) as { dataset: { id: string; name: string } };
    expect(dataset.name).toBe("qa-golden-set");

    // Import JSONL items into versioned Mastra Dataset
    const jsonl = [
      JSON.stringify({ input: "What is Mastra?", output: "A TypeScript AI framework.", groundTruth: "TypeScript AI framework" }),
      JSON.stringify({ input: "What is A2A?", output: "Agent-to-Agent protocol.", groundTruth: "Agent-to-Agent protocol" }),
    ].join("\n");
    const importRes = await app.request(`/api/v1/datasets/${dataset.id}/import-jsonl`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rawJsonl: jsonl }),
    });
    expect(importRes.status).toBe(201);
    const imported = (await importRes.json()) as { importedCount: number };
    expect(imported.importedCount).toBe(2);

    // Snapshot round-trip via createDatasetSnapshot / parseDatasetSnapshot
    const snapshot = await datasetsEngine.createSnapshot(dataset.id);
    expect(snapshot.items.length).toBe(2);
    const parsedSnapshot = datasetsEngine.parseSnapshot(JSON.stringify(snapshot));
    expect(parsedSnapshot.digest).toBe(snapshot.digest);

    // Run two Mastra Experiments and compare them
    const exp1 = await datasetsEngine.runExperiment({
      datasetId: dataset.id,
      name: "baseline-run",
      targetType: "agent",
      targetId: "echoAgent",
      scorerIds: ["nonEmptyScorer"],
    });
    expect("experimentId" in exp1).toBe(true);
    if ("succeededCount" in exp1) {
      expect(exp1.succeededCount).toBe(2);
    }

    const exp2 = await datasetsEngine.runExperiment({
      datasetId: dataset.id,
      name: "variant-run",
      targetType: "agent",
      targetId: "echoAgent",
      scorerIds: ["nonEmptyScorer"],
    });

    const compareRes = await app.request("/api/v1/datasets/experiments/compare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        experimentIds: [exp1.experimentId, exp2.experimentId],
        baselineId: exp1.experimentId,
      }),
    });
    expect(compareRes.status).toBe(200);
    const comparison = (await compareRes.json()) as {
      baselineId: string;
      items: Array<{ itemId: string }>;
    };
    expect(comparison.baselineId).toBe(exp1.experimentId);
    expect(comparison.items.length).toBe(2);
  });
});

describe("Schedules, Background Tasks, Evented Workflows & Channels", () => {
  test("Schedules CRUD (agent + workflow schedules, pause, resume, delete)", async () => {
    const { app } = createTestHarness();

    const createAgentSched = await app.request("/api/v1/schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: "echoAgent",
        prompt: "Generate daily status summary",
        cron: "0 9 * * *",
        name: "daily-briefing",
      }),
    });
    expect(createAgentSched.status).toBe(201);
    const created = (await createAgentSched.json()) as { id: string; status: string };
    expect(created.id.startsWith("agent_")).toBe(true);
    expect(created.status).toBe("active");

    const pauseRes = await app.request(`/api/v1/schedules/${created.id}/pause`, { method: "POST" });
    expect(pauseRes.status).toBe(200);
    expect(((await pauseRes.json()) as { status: string }).status).toBe("paused");

    const resumeRes = await app.request(`/api/v1/schedules/${created.id}/resume`, { method: "POST" });
    expect(resumeRes.status).toBe(200);
    expect(((await resumeRes.json()) as { status: string }).status).toBe("active");

    const listRes = await app.request("/api/v1/schedules");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { schedules: Array<{ id: string }> };
    expect(listed.schedules.some((s) => s.id === created.id)).toBe(true);

    const delRes = await app.request(`/api/v1/schedules/${created.id}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);
  });

  test("Background Tasks enqueue, execute static executor, and complete", async () => {
    const { app, backgroundTasksEngine } = createTestHarness();

    try {
      const enqueueRes = await app.request("/api/v1/background-tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          toolName: "matrix.background.noop",
          args: { payload: "hello-bg" },
          agentId: "echoAgent",
        }),
      });
      expect(enqueueRes.status).toBe(202);
      const enqueued = (await enqueueRes.json()) as { task: { id: string } };
      expect(enqueued.task.id).toBeTruthy();

      const completed = await backgroundTasksEngine.waitForNextTask([enqueued.task.id], 5000);
      expect(completed.status).toBe("completed");
      expect((completed.result as { echo?: string })?.echo).toBe("hello-bg");

      const prompt = backgroundTasksEngine.buildSystemPrompt({
        "matrix.background.noop": { description: "No-op diagnostic task" },
      });
      expect(typeof prompt).toBe("string");
    } finally {
      await backgroundTasksEngine.shutdown();
    }
  });

  test("Evented Workflows execute multi-step pipeline over Mastra PubSub", async () => {
    const { app } = createTestHarness();

    const listRes = await app.request("/api/v1/workflows/evented");
    expect(listRes.status).toBe(200);
    const status = (await listRes.json()) as {
      engine: string;
      workflows: Array<{ id: string }>;
    };
    expect(status.engine).toBe("@mastra/core/workflows/evented");
    expect(status.workflows.some((w) => w.id === "evented-task-pipeline")).toBe(true);

    const startRes = await app.request("/api/v1/workflows/evented/evented-task-pipeline/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        inputData: {
          topic: "Release Checklist",
          items: ["  Build ", "Test", ""],
        },
      }),
    });
    expect(startRes.status).toBe(200);
    const outcome = (await startRes.json()) as {
      status: string;
      result?: { itemCount: number; summary: string; engineType: string };
    };
    expect(outcome.status).toBe("success");
    expect(outcome.result?.itemCount).toBe(2);
    expect(outcome.result?.engineType).toBe("evented");
    expect(outcome.result?.summary).toContain("Release Checklist");
  });

  test("Channels connect agent and dispatch messages via MatrixWebhookChannelProvider", async () => {
    const { app } = createTestHarness();

    const connectRes = await app.request("/api/v1/channels/matrix-webhook/connect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agentId: "echoAgent" }),
    });
    expect(connectRes.status).toBe(201);

    const dispatchRes = await app.request("/api/v1/channels/matrix-webhook/dispatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agentId: "echoAgent",
        threadId: "chan-thread-1",
        text: "Hello from webhook channel",
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatched = (await dispatchRes.json()) as { replyText: string; threadId: string };
    expect(dispatched.threadId).toBe("chan-thread-1");
    expect(dispatched.replyText).toContain("Echo:");
  });
});

describe("Mastra Auth & Logger (@mastra/core/auth, @mastra/core/logger)", () => {
  test("verifies bearer tokens via MatrixMastraAuthProvider and queries ring-buffer logs", async () => {
    const { app, loggerBundle } = createTestHarness();

    const okAuth = await app.request("/api/v1/mastra/auth/verify", {
      method: "POST",
      headers: { Authorization: "Bearer test-secret-token-1234" },
    });
    expect(okAuth.status).toBe(200);
    const okJson = (await okAuth.json()) as {
      authenticated: boolean;
      authorized: boolean;
      resourceId: string;
    };
    expect(okJson.authenticated).toBe(true);
    expect(okJson.authorized).toBe(true);
    expect(okJson.resourceId).toBe("operator-test");

    const badAuth = await app.request("/api/v1/mastra/auth/verify", {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badAuth.status).toBe(401);

    // Emit structured log entries and query via REST
    loggerBundle.logger.info("Matrix logger integration test", { runId: "run-log-42" });
    // Flush transform stream tick
    await new Promise((r) => setTimeout(r, 20));

    const logsRes = await app.request("/api/v1/mastra/logs?runId=run-log-42");
    expect(logsRes.status).toBe(200);
    const logsJson = (await logsRes.json()) as {
      logs: Array<{ msg: string; runId?: string }>;
      total: number;
    };
    expect(logsJson.total).toBeGreaterThanOrEqual(1);
    expect(logsJson.logs[0]?.runId).toBe("run-log-42");
  });
});

describe("A2A Protocol Server & Client (@mastra/core/a2a)", () => {
  test("serves Agent Card, handles JSON-RPC message/send + tasks/get + message/stream, and manages A2AAgent peers", async () => {
    const { app } = createTestHarness();

    // Root Agent Card discovery
    const cardRes = await app.request("/.well-known/agent.json");
    expect(cardRes.status).toBe(200);
    const card = (await cardRes.json()) as { name: string; protocolVersion: string; url: string };
    expect(card.name).toBe("Echo Agent");
    expect(card.protocolVersion).toBe("0.3.0");
    expect(card.url).toContain("/api/v1/a2a/echoAgent");

    // JSON-RPC 2.0 message/send
    const sendRes = await app.request("/api/v1/a2a/echoAgent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "rpc-1",
        method: "message/send",
        params: {
          message: {
            kind: "message",
            messageId: "m-1",
            role: "user",
            parts: [{ kind: "text", text: "Ping via A2A" }],
          },
        },
      }),
    });
    expect(sendRes.status).toBe(200);
    const sendJson = (await sendRes.json()) as {
      result?: { id: string; status: { state: string; message?: { parts: Array<{ text?: string }> } } };
    };
    expect(sendJson.result?.status.state).toBe("completed");
    const taskId = sendJson.result!.id;
    expect(sendJson.result?.status.message?.parts[0]?.text).toContain("Echo:");

    // JSON-RPC 2.0 tasks/get
    const getTaskRes = await app.request("/api/v1/a2a/echoAgent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "rpc-2",
        method: "tasks/get",
        params: { id: taskId },
      }),
    });
    expect(getTaskRes.status).toBe(200);
    const taskJson = (await getTaskRes.json()) as { result?: { id: string; status: { state: string } } };
    expect(taskJson.result?.id).toBe(taskId);
    expect(taskJson.result?.status.state).toBe("completed");

    // JSON-RPC 2.0 message/stream SSE
    const streamRes = await app.request("/api/v1/a2a/echoAgent", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "rpc-3",
        method: "message/stream",
        params: {
          message: {
            kind: "message",
            messageId: "m-2",
            role: "user",
            parts: [{ kind: "text", text: "Stream via A2A" }],
          },
        },
      }),
    });
    expect(streamRes.status).toBe(200);
    const sseBody = await streamRes.text();
    expect(sseBody).toContain("artifact-update");
    expect(sseBody).toContain("streamed-ok");
    expect(sseBody).toContain('"final":true');

    // A2A Client peer registry & env parser
    const parsedPeers = parseA2APeersEnv(
      JSON.stringify([{ id: "peer-1", url: "http://127.0.0.1:4200/api/v1/a2a/helper" }]),
    );
    expect(parsedPeers.length).toBe(1);
    expect(parsedPeers[0]?.id).toBe("peer-1");

    const regPeerRes = await app.request("/api/v1/a2a/peers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "remote-coder",
        name: "Remote Coder",
        url: "http://127.0.0.1:4200/api/v1/a2a/coder",
      }),
    });
    expect(regPeerRes.status).toBe(201);

    const peersRes = await app.request("/api/v1/a2a/peers");
    expect(peersRes.status).toBe(200);
    const peersJson = (await peersRes.json()) as { peers: Array<{ id: string }> };
    expect(peersJson.peers.some((p) => p.id === "remote-coder")).toBe(true);
  });
});
