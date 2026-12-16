import { describe, expect, test } from "bun:test";
import {
  EmbeddingProvider,
  loadCoreConfig,
  MLXQueueTimeoutError,
  MLXSerialQueue,
  ModelRouter,
} from "@matrix-agent/core-infra";
import { MlxServerModelManager } from "../src/mlx/model-manager.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class StubMlxModelManager extends MlxServerModelManager {
  loadedModel: string | null = null;
  restartCalls: string[] = [];
  readyResult = true;
  restartGate: ReturnType<typeof deferred> | null = null;
  failModels = new Set<string>();

  constructor(verifiedTtlMs = 15_000) {
    super({
      pidFile: "nonexistent-test.pid",
      restartScript: "restart-mlx.sh",
      readyTimeoutMs: 5_000,
      verifiedTtlMs,
    });
  }

  override async readLoadedModel(): Promise<string | null> {
    return this.loadedModel;
  }

  protected override async restartServer(modelId: string): Promise<void> {
    this.restartCalls.push(modelId);
    if (this.restartGate) {
      await this.restartGate.promise;
    }
    if (this.failModels.has(modelId)) {
      throw new Error(`simulated load failure for ${modelId}`);
    }
    this.loadedModel = modelId;
  }

  protected override async isReady(_modelId: string): Promise<boolean> {
    return this.readyResult;
  }
}

describe("MLXSerialQueue unified resource management", () => {
  test("executes 6-tier priorities in hardware scheduling order", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 5_000 });
    const blocker = deferred<void>();
    const order: string[] = [];

    const first = queue.enqueue(
      "holder",
      async () => {
        await blocker.promise;
        order.push("holder");
      },
      { priority: "interactive-chat", workload: "llm" },
    );

    const p6 = queue.enqueue(
      "bg-evals",
      async () => {
        order.push("bg-evals");
      },
      { priority: "background-evals" },
    );
    const p5 = queue.enqueue(
      "bg-mem",
      async () => {
        order.push("bg-mem");
      },
      { priority: "background-memory" },
    );
    const p4 = queue.enqueue(
      "embed",
      async () => {
        order.push("embed");
      },
      { priority: "interactive-embed", workload: "embedding" },
    );
    const p3 = queue.enqueue(
      "image",
      async () => {
        order.push("image");
      },
      { priority: "interactive-image", workload: "imagegen" },
    );
    const p2 = queue.enqueue(
      "code",
      async () => {
        order.push("code");
      },
      { priority: "interactive-code" },
    );
    const p1 = queue.enqueue(
      "chat",
      async () => {
        order.push("chat");
      },
      { priority: "interactive-chat" },
    );

    const snap = queue.snapshot();
    expect(snap.running).toBe(true);
    expect(snap.activeLabel).toBe("holder");
    expect(snap.activeWorkload).toBe("llm");
    expect(snap.pendingCount).toBe(6);
    expect(snap.memoryBudgetMb).toBeGreaterThanOrEqual(4096);

    blocker.resolve();
    await Promise.all([first, p1, p2, p3, p4, p5, p6]);

    expect(order).toEqual(["holder", "chat", "code", "image", "embed", "bg-mem", "bg-evals"]);
    expect(queue.snapshot().completedCount).toBe(7);
  });

  test("allows re-entrant nested calls without deadlocking", async () => {
    const queue = new MLXSerialQueue();
    const result = await queue.enqueue(
      "outer-chat",
      async () => {
        const inner = await queue.enqueue("inner-imagegen", async () => "nested-ok", {
          priority: "interactive-image",
          workload: "imagegen",
        });
        return `outer:${inner}`;
      },
      { priority: "interactive-chat", workload: "llm" },
    );
    expect(result).toBe("outer:nested-ok");
  });

  test("enforces queueTimeoutMs and records timedOutCount", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 30 });
    const blocker = deferred<void>();

    const first = queue.enqueue("slow-llm", async () => {
      await blocker.promise;
    });

    await expect(
      queue.enqueue("impatient-task", async () => "never", { queueTimeoutMs: 25 }),
    ).rejects.toBeInstanceOf(MLXQueueTimeoutError);

    blocker.resolve();
    await first;
    expect(queue.snapshot().timedOutCount).toBe(1);
    expect(queue.snapshot().completedCount).toBe(1);
  });

  test("cancels queued task immediately on AbortSignal", async () => {
    const queue = new MLXSerialQueue();
    const blocker = deferred<void>();
    const ac = new AbortController();
    let ran = false;

    const first = queue.enqueue("holder", async () => {
      await blocker.promise;
    });
    const second = queue.enqueue(
      "cancelled-task",
      async () => {
        ran = true;
      },
      { signal: ac.signal },
    );

    ac.abort();
    await expect(second).rejects.toThrow("aborted while queued");
    blocker.resolve();
    await first;

    expect(ran).toBe(false);
    expect(queue.snapshot().abortedCount).toBe(1);
  });

  test("releases active slot only after an aborted running task settles", async () => {
    const queue = new MLXSerialQueue();
    const ac = new AbortController();
    const gate = deferred<void>();
    const order: string[] = [];

    const first = queue.enqueue(
      "active-task",
      async () => {
        await gate.promise;
        order.push("active-settled");
      },
      { signal: ac.signal, priority: "interactive-chat" },
    );
    const firstOutcome = first.then(
      () => null,
      (err: unknown) => err,
    );
    const second = queue.enqueue(
      "next-task",
      async () => {
        order.push("next");
      },
      { priority: "interactive-chat" },
    );

    ac.abort();
    const firstError = await firstOutcome;
    expect(firstError).toBeInstanceOf(Error);
    expect((firstError as Error).message).toContain("aborted while running");
    // The hardware slot must not overlap while the aborted fn is still winding down.
    await Bun.sleep(5);
    expect(order).toEqual([]);
    expect(queue.snapshot().running).toBe(true);
    expect(queue.snapshot().pendingCount).toBe(1);

    gate.resolve();
    await second;
    expect(order).toEqual(["active-settled", "next"]);
    expect(queue.snapshot().abortedCount).toBe(1);
    expect(queue.snapshot().completedCount).toBe(1);
  });

  test("timeout frees the queue and allows subsequent tasks to run", async () => {
    const queue = new MLXSerialQueue({ defaultQueueTimeoutMs: 5_000 });
    const gate = deferred<void>();

    const holder = queue.enqueue("holder", async () => {
      await gate.promise;
    });
    await expect(
      queue.enqueue("times-out", async () => "never", {
        queueTimeoutMs: 15,
        priority: "background-evals",
      }),
    ).rejects.toBeInstanceOf(MLXQueueTimeoutError);

    const after = queue.enqueue("after-timeout", async () => "ok");
    gate.resolve();
    await holder;
    expect(await after).toBe("ok");
    expect(queue.snapshot().timedOutCount).toBe(1);
    expect(queue.snapshot().completedCount).toBe(2);
  });

  test("prevents background starvation via priority aging", async () => {
    const queue = new MLXSerialQueue({
      agingThresholdMs: 20,
      agingStepMs: 5,
      defaultQueueTimeoutMs: 5_000,
    });
    const blocker = deferred<void>();
    const order: string[] = [];

    const first = queue.enqueue("holder", async () => {
      await blocker.promise;
    });

    const oldBg = queue.enqueue(
      "old-bg-eval",
      async () => {
        order.push("old-bg-eval");
      },
      { priority: "background-evals" },
    );

    // Wait long enough for old-bg-eval to age all the way to weight 0.
    await new Promise((r) => setTimeout(r, 60));

    const freshChat = queue.enqueue(
      "fresh-chat",
      async () => {
        order.push("fresh-chat");
      },
      { priority: "interactive-chat" },
    );

    blocker.resolve();
    await Promise.all([first, oldBg, freshChat]);

    // Both have effective weight 0; old-bg-eval was enqueued earlier so FIFO runs it first.
    expect(order).toEqual(["old-bg-eval", "fresh-chat"]);
  });

  test("never blocks cloud inference when local MLX queue is busy", async () => {
    const config = loadCoreConfig({
      DEEPSEEK_API_KEY: "test-key",
    });
    const router = new ModelRouter(config);
    const localModel = router.resolve("local", "chat");
    const cloudModel = router.resolve("cloud-fast", "chat");

    const blocker = deferred<void>();
    const localPromise = router.executeWithGuard(localModel, "local-turn", async () => {
      await blocker.promise;
      return "local-done";
    });

    const cloudResult = await router.executeWithGuard(cloudModel, "cloud-turn", async () => {
      return "cloud-immediate";
    });
    expect(cloudResult).toBe("cloud-immediate");
    expect(router.mlxQueue.snapshot().running).toBe(true);

    blocker.resolve();
    expect(await localPromise).toBe("local-done");
  });
});

describe("MlxServerModelManager lifecycle & deduplication", () => {
  test("coalesces concurrent switches to the same model and uses verified TTL fast path", async () => {
    const manager = new StubMlxModelManager(15_000);
    manager.restartGate = deferred<void>();

    const p1 = manager.ensureLoaded("model-a");
    const p2 = manager.ensureLoaded("model-a");
    const p3 = manager.ensureLoaded("model-a");

    expect(manager.getStatus().switchingTo).toBe("model-a");
    manager.restartGate.resolve();
    await Promise.all([p1, p2, p3]);

    expect(manager.restartCalls).toEqual(["model-a"]);
    expect(manager.getStatus().switchCount).toBe(1);
    expect(manager.getStatus().dedupedCount).toBe(2);

    // Subsequent call within verified TTL skips redundant probes.
    await manager.ensureLoaded("model-a");
    expect(manager.restartCalls).toEqual(["model-a"]);
    expect(manager.getStatus().dedupedCount).toBe(3);
  });

  test("honors AbortSignal during ensureLoaded", async () => {
    const manager = new StubMlxModelManager();
    const ac = new AbortController();
    ac.abort();
    await expect(manager.ensureLoaded("model-b", { signal: ac.signal })).rejects.toThrow("aborted");
  });

  test("serializes concurrent switches to different models in order", async () => {
    const manager = new StubMlxModelManager(0);
    manager.restartGate = deferred<void>();

    const first = manager.ensureLoaded("model-a");
    const second = manager.ensureLoaded("model-b");
    await Bun.sleep(0);
    expect(manager.restartCalls).toEqual(["model-a"]);

    manager.restartGate.resolve();
    await Promise.all([first, second]);

    expect(manager.restartCalls).toEqual(["model-a", "model-b"]);
    expect(manager.getStatus().activeModelId).toBe("model-b");
    expect(manager.getStatus().switchCount).toBe(2);
  });

  test("aborting a waiter does not cancel an in-flight switch for other callers", async () => {
    const manager = new StubMlxModelManager(0);
    manager.restartGate = deferred<void>();

    const p1 = manager.ensureLoaded("model-a");
    const ac = new AbortController();
    const p2 = manager.ensureLoaded("model-a", { signal: ac.signal });
    ac.abort();
    await expect(p2).rejects.toThrow("aborted");

    manager.restartGate.resolve();
    await p1;
    expect(manager.getStatus().activeModelId).toBe("model-a");
    expect(manager.restartCalls).toEqual(["model-a"]);
  });

  test("a failed model switch is reported and does not poison later switches", async () => {
    const manager = new StubMlxModelManager(0);
    manager.failModels.add("model-bad");

    await expect(manager.ensureLoaded("model-bad")).rejects.toThrow(
      'Failed to load local MLX model "model-bad"',
    );
    expect(manager.getStatus().activeModelId).toBeNull();

    await manager.ensureLoaded("model-good");
    expect(manager.getStatus().activeModelId).toBe("model-good");
    expect(manager.getStatus().switchCount).toBe(1);
  });
});

describe("EmbeddingProvider strict vector-space protection", () => {
  test("refuses to silently truncate mismatched dimensions when allowFallback is false", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          object: "list",
          data: [{ object: "embedding", index: 0, embedding: [0.1, 0.2, 0.3] }],
          model: "test-model",
          usage: { prompt_tokens: 1, total_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    try {
      const provider = new EmbeddingProvider({
        EMBEDDING_BASE_URL: "http://127.0.0.1:8081/v1",
        EMBEDDING_API_KEY: "local",
        EMBEDDING_MODEL: "test-model",
        EMBEDDING_DIMENSIONS: 2304,
      });

      await expect(provider.embed("hello", { allowFallback: false })).rejects.toThrow(
        "Embedding dimension mismatch",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
