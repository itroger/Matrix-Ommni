import { describe, expect, test } from "bun:test";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { parseDatasetSnapshot } from "@mastra/core/datasets";
import { createScorer } from "@mastra/core/evals";
import { InMemoryStore } from "@mastra/core/storage";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { MatrixMastraAuthProvider } from "../src/mastra/auth/mastra-auth.ts";
import {
  buildMatrixBackgroundTasksPrompt,
  createMatrixBackgroundTasksConfig,
  registerMatrixBackgroundExecutors,
} from "../src/mastra/background-tasks/mastra-background-tasks.ts";
import { createMatrixDatasetSnapshot } from "../src/mastra/datasets/mastra-datasets.ts";
import { createMatrixMastraLogger } from "../src/mastra/logger/mastra-logger.ts";
import {
  createOmStreamTransform,
  MatrixOmEventTracker,
} from "../src/mastra/memory/mastra-om-events.ts";
import { createMatrixSchedulesConfig } from "../src/mastra/schedules/mastra-schedules.ts";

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
  const { schedulesConfig } = createMatrixSchedulesConfig();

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
    server: { auth: authProvider },
  });

  const registeredBgTools = registerMatrixBackgroundExecutors(mastra);

  return {
    config,
    mastra,
    registeredBgTools,
    authProvider,
    loggerBundle,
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
  test("supports dataset CRUD, item insertion, snapshots, experiments, and comparison natively", async () => {
    const { mastra } = createTestHarness();

    const handle = await mastra.datasets.create({
      name: "qa-golden-set",
      description: "Golden Q&A dataset",
      targetType: "agent",
      targetIds: ["echoAgent"],
    });
    const dataset = await handle.getDetails();
    expect(dataset.name).toBe("qa-golden-set");

    const added = await handle.addItems({
      items: [
        {
          input: "What is Mastra?",
          groundTruth: { expected: "TypeScript AI framework" },
        },
        {
          input: "What is A2A?",
          groundTruth: { expected: "Agent-to-Agent protocol" },
        },
      ],
    });
    expect(added.length).toBe(2);

    const snapshot = await createMatrixDatasetSnapshot(mastra, dataset.id);
    expect(snapshot.items.length).toBe(2);
    const parsedSnapshot = parseDatasetSnapshot(JSON.stringify(snapshot));
    expect(parsedSnapshot.digest).toBe(snapshot.digest);

    const exp1 = await handle.startExperiment({
      name: "baseline-run",
      targetType: "agent",
      targetId: "echoAgent",
      scorers: [mastra.getScorer("nonEmptyScorer")],
    });
    expect("experimentId" in exp1).toBe(true);
    if ("succeededCount" in exp1) {
      expect(exp1.succeededCount).toBe(2);
    }

    const exp2 = await handle.startExperiment({
      name: "variant-run",
      targetType: "agent",
      targetId: "echoAgent",
      scorers: [mastra.getScorer("nonEmptyScorer")],
    });

    const comparison = await mastra.datasets.compareExperiments({
      experimentIds: [exp1.experimentId, exp2.experimentId],
      baselineId: exp1.experimentId,
    });
    expect(comparison.baselineId).toBe(exp1.experimentId);
    expect(comparison.items.length).toBe(2);
  });

  test("snapshot export paginates through every dataset item", async () => {
    const { mastra } = createTestHarness();

    const handle = await mastra.datasets.create({
      name: "large-dataset",
      description: "Exceeds a single snapshot page",
    });
    const dataset = await handle.getDetails();
    const itemCount = 1005;
    await handle.addItems({
      items: Array.from({ length: itemCount }, (_, index) => ({
        input: `question-${index}`,
        groundTruth: `answer-${index}`,
        ...(index === 0
          ? {
              externalId: "q-0",
              expectedTrajectory: [{ role: "assistant", content: "answer-0" }],
              requestContext: { locale: "en" },
              metadata: { source: "seed" },
            }
          : {}),
      })),
    });

    const snapshot = await createMatrixDatasetSnapshot(mastra, dataset.id);
    expect(snapshot.items.length).toBe(itemCount);
    const first = snapshot.items.find((item) => (item.payload.input as string) === "question-0");
    expect(first?.payload.externalId).toBe("q-0");
    expect(first?.payload.expectedTrajectory).toEqual([{ role: "assistant", content: "answer-0" }]);
    expect(first?.payload.requestContext).toEqual({ locale: "en" });
    expect(first?.payload.metadata).toEqual({ source: "seed" });
    expect(parseDatasetSnapshot(JSON.stringify(snapshot)).digest).toBe(snapshot.digest);
  });
});

describe("Schedules, Background Tasks, Evented Workflows & Channels", () => {
  test("Schedules CRUD (agent schedules, pause, resume, delete) natively via mastra.schedules", async () => {
    const { mastra, config } = createTestHarness();

    const created = await mastra.schedules.create({
      timezone: config.MASTRA_SCHEDULER_TIMEZONE,
      agentId: "echoAgent",
      prompt: "Generate daily status summary",
      cron: "0 9 * * *",
      name: "daily-briefing",
    } as never);
    expect(created.id.startsWith("agent_")).toBe(true);
    expect(created.status).toBe("active");

    const paused = await mastra.schedules.pause(created.id);
    expect(paused.status).toBe("paused");

    const resumed = await mastra.schedules.resume(created.id);
    expect(resumed.status).toBe("active");

    const listed = await mastra.schedules.list({});
    expect(listed.some((s: { id: string }) => s.id === created.id)).toBe(true);

    await mastra.schedules.delete(created.id);
    const afterDelete = await mastra.schedules.list({});
    expect(afterDelete.some((s: { id: string }) => s.id === created.id)).toBe(false);
  });

  test("Background Tasks enqueue, execute static executor, and complete natively via mastra.backgroundTaskManager", async () => {
    const { mastra, registeredBgTools } = createTestHarness();
    const manager = mastra.backgroundTaskManager!;
    await manager.init(mastra.pubsub);

    try {
      const enqueued = await manager.enqueue({
        runId: crypto.randomUUID(),
        toolName: "matrix.background.noop",
        toolCallId: `tc_${crypto.randomUUID()}`,
        args: { payload: "hello-bg" },
        agentId: "echoAgent",
      });
      expect(enqueued.task.id).toBeTruthy();

      const completed = await manager.waitForNextTask([enqueued.task.id], { timeoutMs: 5000 });
      expect(completed.status).toBe("completed");
      expect((completed.result as { echo?: string })?.echo).toBe("hello-bg");

      const prompt = buildMatrixBackgroundTasksPrompt(registeredBgTools);
      expect(typeof prompt).toBe("string");
    } finally {
      await manager.shutdown();
    }
  });
});

describe("Mastra Auth & Logger (@mastra/core/auth, @mastra/core/logger)", () => {
  test("verifies bearer tokens via MatrixMastraAuthProvider and queries ring-buffer logs", async () => {
    const { authProvider, loggerBundle } = createTestHarness();

    const dummyReq = new Request("http://127.0.0.1/api/mastra/agents");
    const okUser = await authProvider.authenticateToken("Bearer test-secret-token-1234", dummyReq);
    expect(okUser).not.toBeNull();
    expect(authProvider.authorizeUser(okUser!, dummyReq)).toBe(true);
    expect(authProvider.mapUserToResourceId(okUser!)).toBe("operator-test");

    const badUser = await authProvider.authenticateToken("Bearer wrong-token", dummyReq);
    expect(badUser).toBeNull();

    // Emit structured log entries and query via REST
    loggerBundle.logger.info("Matrix logger integration test", { runId: "run-log-42" });
    // Flush transform stream tick
    await new Promise((r) => setTimeout(r, 20));

    // Log listing is served natively at {prefix}/logs; query the transport here.
    const logsJson = await loggerBundle.transport.listLogsByRunId({
      runId: "run-log-42",
      page: 1,
      perPage: 50,
    });
    expect(logsJson.total).toBeGreaterThanOrEqual(1);
    expect(logsJson.logs[0]?.runId).toBe("run-log-42");
  });
});
