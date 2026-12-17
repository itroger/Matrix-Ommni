import { describe, expect, test } from "bun:test";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import {
  createMlxGuardedLanguageModel,
  loadCoreConfig,
  MLXSerialQueue,
  ModelRouter,
} from "@matrix-agent/core-infra";

function fakeModel(
  doStreamImpl: (
    options: LanguageModelV4CallOptions,
  ) => Promise<{ stream: ReadableStream<LanguageModelV4StreamPart> }>,
): LanguageModelV4 {
  return {
    specificationVersion: "v4",
    provider: "test-mlx",
    modelId: "test-mlx-model",
    supportedUrls: {},
    async doGenerate() {
      throw new Error("doGenerate not used in this test");
    },
    doStream: doStreamImpl,
  } as unknown as LanguageModelV4;
}

function closedStream(): ReadableStream<LanguageModelV4StreamPart> {
  return new ReadableStream<LanguageModelV4StreamPart>({
    start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id: "t1" });
      controller.enqueue({ type: "text-delta", id: "t1", delta: "ok" });
      controller.enqueue({ type: "text-end", id: "t1" });
      controller.enqueue({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
      });
      controller.close();
    },
  });
}

async function consume(stream: ReadableStream<unknown>): Promise<void> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done } = await reader.read();
      if (done) return;
    }
  } finally {
    reader.releaseLock();
  }
}

describe("MLX guarded language model (inference-scoped scheduling)", () => {
  test("holds the hardware lock only while a model stream is actually being consumed", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 5_000 });
    let streamController!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
    const openStream = new ReadableStream<LanguageModelV4StreamPart>({
      start(controller) {
        streamController = controller;
      },
    });
    let starts = 0;
    let prepares = 0;

    const model = createMlxGuardedLanguageModel({
      queue,
      model: fakeModel(async () => {
        starts += 1;
        return { stream: starts === 1 ? openStream : closedStream() };
      }),
      label: "test",
      priority: "interactive-code",
      workload: "llm",
      prepare: async () => {
        prepares += 1;
      },
    });

    const first = await model.doStream({ prompt: [] });
    expect(prepares).toBe(1);
    expect(starts).toBe(1);
    expect(queue.snapshot()).toMatchObject({
      running: true,
      activeWorkload: "llm",
      activePriority: "interactive-code",
    });

    // A second inference waits while the first turn is still generating.
    const secondPromise = model.doStream({ prompt: [] });
    await Bun.sleep(10);
    expect(starts).toBe(1);
    expect(queue.snapshot().pendingCount).toBe(1);

    // Finishing the first stream releases the lock and lets the next inference in.
    streamController.enqueue({ type: "stream-start", warnings: [] });
    streamController.enqueue({ type: "text-start", id: "t1" });
    streamController.enqueue({ type: "text-delta", id: "t1", delta: "done" });
    streamController.enqueue({ type: "text-end", id: "t1" });
    streamController.enqueue({
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
    });
    streamController.close();
    await consume(first.stream);

    const second = await secondPromise;
    await consume(second.stream);
    expect(starts).toBe(2);
    expect(prepares).toBe(2);
    expect(queue.snapshot().running).toBe(false);
    expect(queue.snapshot().completedCount).toBe(2);
  });

  test("releases the lock between tool/approval phases so other inference can enter", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 5_000 });
    const run = async (label: string, priority: "interactive-chat" | "interactive-code") => {
      const model = createMlxGuardedLanguageModel({
        queue,
        model: fakeModel(async () => ({ stream: closedStream() })),
        label,
        priority,
        workload: "llm",
      });
      const result = await model.doStream({ prompt: [] });
      await consume(result.stream);
    };

    // Step 1 of a turn completes inference, then the turn "executes a tool".
    await run("turn-1-step-1", "interactive-chat");
    expect(queue.snapshot().running).toBe(false);

    // While turn 1 is in a tool / approval wait, another request can infer.
    const toolPhase = (async () => {
      await Bun.sleep(5);
      return "tool-result";
    })();
    await run("turn-2", "interactive-code");
    expect(await toolPhase).toBe("tool-result");

    // Step 2 of turn 1 re-enters the queue only for its own model call.
    await run("turn-1-step-2", "interactive-chat");
    expect(queue.snapshot().completedCount).toBe(3);
    expect(queue.snapshot().running).toBe(false);
  });

  test("aborting an active stream cancels it and releases the queue for the next task", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 5_000 });
    const ac = new AbortController();
    let activeStreamController!: ReadableStreamDefaultController<LanguageModelV4StreamPart>;
    let starts = 0;

    const model = createMlxGuardedLanguageModel({
      queue,
      model: fakeModel(async () => {
        starts += 1;
        if (starts === 1) {
          return {
            stream: new ReadableStream<LanguageModelV4StreamPart>({
              start(controller) {
                activeStreamController = controller;
              },
            }),
          };
        }
        return { stream: closedStream() };
      }),
      label: "cancel-test",
      priority: "interactive-chat",
      workload: "llm",
    });

    const first = await model.doStream({ prompt: [], abortSignal: ac.signal });
    const reader = first.stream.getReader();
    const pendingRead = reader.read();
    const secondPromise = model.doStream({ prompt: [] });

    ac.abort(new Error("user cancelled"));
    await pendingRead.catch(() => {});
    reader.releaseLock();

    const second = await secondPromise;
    await consume(second.stream);
    expect(starts).toBe(2);
    expect(queue.snapshot().abortedCount).toBe(1);
    expect(queue.snapshot().running).toBe(false);
    // The underlying raw stream was cancelled by the abort handler.
    expect(activeStreamController).toBeDefined();
  });

  test("queue timeout rejects a waiting model call without running inference or prepare", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 20 });
    let secondPrepared = false;
    let secondStarted = false;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const holder = createMlxGuardedLanguageModel({
      queue,
      model: fakeModel(async () => ({
        stream: new ReadableStream<LanguageModelV4StreamPart>({
          async start(controller) {
            await firstGate;
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.close();
          },
        }),
      })),
      label: "holder",
      priority: "interactive-chat",
      workload: "llm",
    });

    const waiter = createMlxGuardedLanguageModel({
      queue,
      model: fakeModel(async () => {
        secondStarted = true;
        return { stream: closedStream() };
      }),
      label: "waiter",
      priority: "background-evals",
      workload: "llm",
      prepare: async () => {
        secondPrepared = true;
      },
    });

    const firstResult = await holder.doStream({ prompt: [] });
    const waiting = waiter.doStream({ prompt: [] });
    await expect(waiting).rejects.toThrow("timed out");
    releaseFirst();
    await consume(firstResult.stream);

    expect(secondPrepared).toBe(false);
    expect(secondStarted).toBe(false);
    expect(queue.snapshot().timedOutCount).toBe(1);
    expect(queue.snapshot().running).toBe(false);
  });

  test("ModelRouter assigns six-tier priorities from interaction mode and options", () => {
    const router = new ModelRouter(loadCoreConfig({}));
    expect(router.resolve("local", "chat").priority).toBe("interactive-chat");
    expect(router.resolve("local", "code").priority).toBe("interactive-code");
    expect(
      router.resolve("local", "chat", undefined, { priority: "background-evals" }).priority,
    ).toBe("background-evals");
    expect(
      router.resolve("local", "code", undefined, { priority: "background-memory" }).priority,
    ).toBe("background-memory");
    expect(router.resolveVision().priority).toBe("interactive-chat");
  });

  test("runs prepare inside the held lock before calling the underlying model", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 5_000 });
    const events: string[] = [];
    const model = createMlxGuardedLanguageModel({
      queue,
      model: fakeModel(async () => {
        events.push(`infer:${queue.snapshot().running}`);
        return { stream: closedStream() };
      }),
      label: "prepare-order",
      priority: "interactive-chat",
      workload: "llm",
      prepare: async () => {
        events.push(`prepare:${queue.snapshot().running}`);
        await Bun.sleep(5);
      },
    });

    const result = await model.doStream({ prompt: [] });
    await consume(result.stream);
    expect(events).toEqual(["prepare:true", "infer:true"]);
    expect(queue.snapshot().running).toBe(false);
  });
});
