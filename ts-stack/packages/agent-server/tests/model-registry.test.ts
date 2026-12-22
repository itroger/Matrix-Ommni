import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCoreConfig, MLXSerialQueue, ModelRouter } from "@matrix-agent/core-infra";
import { OmniModelRegistryEntrySchema } from "@matrix-agent/shared-types";
import { LocalMlxVlmManager } from "../src/mlx/model-manager.ts";

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

test("local services use distinct default ports", () => {
  const config = loadCoreConfig({});
  expect(config.OMNI_PORT).toBe(8080);
  expect(config.MLX_BASE_URL).toBe("http://127.0.0.1:8081/v1");
  expect(config.MLX_VLM_BASE_URL).toBe("http://127.0.0.1:8082/v1");
  expect(config.IMAGEGEN_BASE_URL).toBe("http://127.0.0.1:8083");
  expect(config.EMBEDDING_BASE_URL).toBe("http://127.0.0.1:8084/v1");
});

function fixture() {
  const config = loadCoreConfig({
    MLX_MODELS: "org/12B-8bit,org/12B-8bit",
    MLX_DEFAULT_MODEL: "org/12B-8bit",
    DEEPSEEK_BASE_URL: "https://user:password@example.org/api?token=secret",
  });
  const router = new ModelRouter(config, new MLXSerialQueue({ memoryBudgetMb: 16384 }));
  const calls: string[] = [];
  let fail = false;
  const loaded = new Set(["8081", "8084", "8083"]);
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { port, pathname } = new URL(input instanceof Request ? input.url : input);
    if (!port) throw new Error("unexpected external call");
    if (pathname === "/health")
      return Response.json({
        engine: "mlx-swift",
        model: port === "8084" ? config.EMBEDDING_MODEL : config.MLX_DEFAULT_MODEL,
        loaded: loaded.has(port),
        pup_loaded: false,
      });
    if (pathname === "/unload" && init?.method === "POST") {
      calls.push(port);
      if (fail) return Response.json({ loaded: true });
      loaded.delete(port);
      return Response.json({ loaded: false });
    }
    throw new Error("unexpected request");
  }, original);
  router.mlxQueue.prepareWorkload = (kind, budget, mb) =>
    router.registry.prepare(kind, budget, mb, () => {});
  return {
    router,
    calls,
    loaded,
    setFail: (v: boolean) => {
      fail = v;
    },
  };
}

test("registry preserves profiles, deduplicates models and strips endpoint credentials", async () => {
  const { router } = fixture();
  const entries = await router.registry.snapshot();
  for (const entry of entries) OmniModelRegistryEntrySchema.parse(entry);
  expect(router.listLocalModels()).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    kind: "llm",
    quantization: "8bit",
    runtimeStatus: "loaded",
    contextWindow: router.getConfiguredModelProfile("mlx", "org/12B-8bit").contextWindow,
  });
  expect(entries[0]?.estimatedMemoryMb).toBeGreaterThan(12000);
  expect(entries.find((e) => e.kind === "deepseek")?.endpoint).toBe("https://example.org/api");
});

test("cache detection rejects incomplete shards and refreshes without restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "matrix-reg-"));
  try {
    const router = new ModelRouter(
      loadCoreConfig({ MLX_MODELS: dir, MLX_BASE_URL: "http://localhost:8081/v1" }),
    );
    fixture();
    await writeFile(join(dir, "config.json"), "{}");
    await writeFile(join(dir, "model-00001-of-00002.safetensors"), "a");
    expect((await router.registry.snapshot())[0]?.downloadStatus).toBe("partial");
    await writeFile(join(dir, "model-00002-of-00002.safetensors"), "b");
    expect((await router.registry.snapshot())[0]?.downloadStatus).toBe("cached");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("evicts heavy peers before inference, keeps fitting embeddings, and recovers from failed unload", async () => {
  const { router, calls, loaded, setFail } = fixture();
  const run = () =>
    router.mlxQueue.enqueue(
      "vision",
      async () => {
        calls.push("infer");
      },
      { workload: "vlm" },
    );
  setFail(true);
  await expect(run()).rejects.toThrow("still resident");
  expect(calls).toEqual(["8081"]);
  setFail(false);
  await run();
  expect(calls.slice(1)).toEqual(["8081", "8083", "infer"]);
  expect(loaded.has("8084")).toBe(true);
  await router.registry.prepare("llm", 8192, 8192, () => {});
  expect(calls.at(-1)).toBe("8084");
});

test("cold VLM triggers generation rather than polling an unloaded model", async () => {
  class Vision extends LocalMlxVlmManager {
    override async readLoadedModel() {
      return "vision";
    }
    override async probeGeneration() {
      return true;
    }
  }
  globalThis.fetch = Object.assign(
    async () => Response.json({ data: [{ id: "vision", loaded: false }] }),
    original,
  );
  const manager = new Vision();
  await manager.ensureLoaded("vision");
  expect(manager.getStatus().activeModelId).toBe("vision");
  manager.markUnloaded();
  expect(manager.getStatus().activeModelId).toBeNull();
});

test("OpenCode guard invokes the router loader only after eviction", async () => {
  const { router, calls } = fixture();
  router.setLocalModelLoader(async ({ modelId }) => {
    calls.push(modelId);
  });
  await router.executeWithGuard(router.resolve("local", "code"), "code", async () =>
    calls.push("run"),
  );
  expect(calls).toEqual(["8083", "org/12B-8bit", "run"]);
});

test("busy image generation prevents a partial switch even before weights are ready", async () => {
  const { router } = fixture();
  const actions: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") actions.push("unload");
    return Response.json({
      engine: "mlx-swift",
      model: "example",
      loaded: true,
      pup_loaded: false,
      busy: String(input).includes("8083"),
    });
  }, original);
  await expect(
    router.mlxQueue.enqueue("vision", async () => actions.push("run"), { workload: "vlm" }),
  ).rejects.toThrow("busy");
  expect(actions).toEqual([]);
});

test("external endpoints never participate in local probes or process swaps", async () => {
  const remote = "https://models.example.org/v1";
  const router = new ModelRouter(
    loadCoreConfig({
      MLX_VLM_BASE_URL: remote,
      IMAGEGEN_BASE_URL: remote,
      EMBEDDING_BASE_URL: remote,
    }),
  );
  const requests: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return Response.json({});
  }, original);
  await router.registry.prepare("llm", 8192, 8192, () => {});
  class Remote extends LocalMlxVlmManager {
    override async readLoadedModel(): Promise<string | null> {
      throw new Error("local PID checked");
    }
  }
  await new Remote(remote).ensureLoaded("remote");
  expect(requests).toEqual([]);
});

test("transformer eviction still releases the residual image pipeline", async () => {
  const { router } = fixture();
  const calls: string[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST") {
      calls.push(String(input));
      return Response.json({ loaded: false, pup_loaded: false });
    }
    return Response.json({
      model: "image",
      loaded: false,
      pup_loaded: false,
      resident: String(input).includes("8083"),
    });
  }, original);
  await router.mlxQueue.enqueue("chat", async () => calls.push("chat"));
  expect(calls).toEqual(["http://127.0.0.1:8083/unload", "chat"]);
});

test("default local picker selects Gemma 26B and keeps Gemma 12B and Muse", () => {
  const router = new ModelRouter(loadCoreConfig({}), new MLXSerialQueue({ memoryBudgetMb: 16384 }));
  const local = router.listSelectableModels().filter((model) => model.tier === "local");
  expect(local.map((model) => [model.modelId, model.default])).toEqual([
    ["mlx-community/gemma-4-26b-a4b-it-4bit", true],
    ["mlx-community/gemma-4-12B-it-8bit", false],
    ["mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit", false],
  ]);
});

test("registers the Muse-Glimmer option on the VLM channel", async () => {
  globalThis.fetch = Object.assign(async () => new Response("", { status: 404 }), original);
  const router = new ModelRouter(loadCoreConfig({}), new MLXSerialQueue({ memoryBudgetMb: 16384 }));
  const entries = await router.registry.snapshot();
  expect(
    entries.find((e) => e.modelId === "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit"),
  ).toMatchObject({
    kind: "vlm",
    endpoint: "http://127.0.0.1:8082/v1",
    switchPolicy: "exclusive",
  });
});
