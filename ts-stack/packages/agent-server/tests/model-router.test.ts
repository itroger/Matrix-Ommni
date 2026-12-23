import { describe, expect, test } from "bun:test";
import {
  injectMlxSampling,
  loadCoreConfig,
  localModelProvider,
  MLXSerialQueue,
  ModelRouter,
} from "@matrix-agent/core-infra";
import { ModelTierSchema } from "@matrix-agent/shared-types";
import { resolveTurnModel } from "../src/mastra/context/model-config.ts";
import { toOpenCodeModelSelection } from "../src/opencode/execution/execution.ts";

describe("ModelTier contract, ModelRouter & MLXSerialQueue", () => {
  test("ModelTierSchema strictly excludes legacy auto tier", () => {
    expect(ModelTierSchema.safeParse("local").success).toBe(true);
    expect(ModelTierSchema.safeParse("cloud-fast").success).toBe(true);
    expect(ModelTierSchema.safeParse("cloud-reasoning").success).toBe(false);
    expect(ModelTierSchema.safeParse("auto").success).toBe(false);
  });

  test("ModelRouter rejects the removed auto tier instead of normalizing it", () => {
    const router = new ModelRouter(loadCoreConfig({}));
    expect(() => router.normalizeTier("auto" as never)).toThrow("Unsupported model tier");
  });

  test("ModelRouter lists only explicit MLX and cloud models", () => {
    const config = loadCoreConfig({
      DEEPSEEK_API_KEY: "test-deepseek-key",
    });
    const router = new ModelRouter(config);

    const chatModels = router.listSelectableModels();
    expect(chatModels.map((m) => m.tier)).toEqual([
      ...config.MLX_MODELS.map(() => "local"),
      "cloud-fast",
    ]);
    const localChatModels = chatModels.filter((m) => m.tier === "local");
    expect(localChatModels.map((m) => m.modelId)).toEqual(config.MLX_MODELS);
    expect(localChatModels.find((m) => m.default)?.modelId).toBe(config.MLX_DEFAULT_MODEL);
    expect(
      router
        .listSelectableModels()
        .filter((m) => m.default)
        .map((m) => m.modelId),
    ).toEqual([config.MLX_DEFAULT_MODEL]);

    const defaultProvider = localModelProvider(config, config.MLX_DEFAULT_MODEL);
    const localChat = router.resolve("local", "chat");
    expect(localChat.isLocal).toBe(true);
    expect(localChat.provider).toBe(defaultProvider);
    expect(localChat.modelId).toBe(config.MLX_DEFAULT_MODEL);

    const localCode = router.resolve("local", "code");
    expect(localCode.isLocal).toBe(true);
    expect(localCode.provider).toBe(defaultProvider);
    expect(localCode.modelId).toBe(config.MLX_DEFAULT_MODEL);

    const overridden = router.resolve("local", "chat", config.MLX_DEFAULT_MODEL);
    expect(overridden.isLocal).toBe(true);
    expect(overridden.provider).toBe(defaultProvider);
    expect(overridden.modelId).toBe(config.MLX_DEFAULT_MODEL);

    const cloud = router.resolve("cloud-fast", "code");
    expect(cloud.isLocal).toBe(false);
    expect(cloud.provider).toBe("deepseek");
    expect(cloud.modelId).toBe(config.DEEPSEEK_MODEL);
  });

  test("DeepSeek cloud resolves the configured default model", () => {
    const config = loadCoreConfig({
      DEEPSEEK_API_KEY: "test-deepseek-key",
      DEEPSEEK_MODEL: "deepseek-flash",
    });
    const router = new ModelRouter(config);

    const status = router.getCloudStatus();
    expect(status.configured).toBe(true);
    expect(status.provider).toBe("deepseek");
    expect(status.model).toBe("deepseek-flash");
    expect(status.baseUrl).toBe("https://api.deepseek.com/v1");

    const cloud = router.resolve("cloud-fast", "code");
    expect(cloud.isLocal).toBe(false);
    expect(cloud.provider).toBe("deepseek");
    expect(cloud.modelId).toBe("deepseek-flash");

    const selectable = router.listSelectableModels();
    const cloudEntry = selectable.find((m) => m.tier === "cloud-fast");
    expect(cloudEntry?.source).toBe("DeepSeek");
    expect(cloudEntry?.configured).toBe(true);
  });

  test("OpenCode Zen cloud takes precedence when OPENCODE_API_KEY is configured", () => {
    const config = loadCoreConfig({
      OPENCODE_API_KEY: "oc_sk_test_key",
      OPENCODE_MODEL: "deepseek-v4.1-flash",
      DEEPSEEK_API_KEY: "test-deepseek-key",
    });
    const router = new ModelRouter(config);

    const status = router.getCloudStatus();
    expect(status.configured).toBe(true);
    expect(status.provider).toBe("opencode");
    expect(status.model).toBe("deepseek-v4.1-flash");
    expect(status.baseUrl).toBe("https://opencode.ai/zen/go/v1");

    const cloud = router.resolve("cloud-fast", "code");
    expect(cloud.isLocal).toBe(false);
    expect(cloud.provider).toBe("opencode");
    expect(cloud.modelId).toBe("deepseek-v4.1-flash");
    expect(cloud.model.provider).toBe("opencode.responses");
    expect(toOpenCodeModelSelection(cloud)).toEqual({
      providerID: "opencode-cloud",
      id: "deepseek-v4.1-flash",
    });

    const selectable = router.listSelectableModels();
    const cloudEntry = selectable.find((m) => m.tier === "cloud-fast");
    expect(cloudEntry?.provider).toBe("opencode");
    expect(cloudEntry?.source).toBe("OpenCode");
    expect(cloudEntry?.configured).toBe(true);
  });

  test("OpenCode Zen supports Responses API models such as gpt-5.4", () => {
    const config = loadCoreConfig({
      OPENCODE_API_KEY: "oc_sk_test_key",
      OPENCODE_MODEL: "gpt-5.4",
    });
    const router = new ModelRouter(config);

    const cloud = router.resolve("cloud-fast", "chat");
    expect(cloud.isLocal).toBe(false);
    expect(cloud.provider).toBe("opencode");
    expect(cloud.modelId).toBe("gpt-5.4");
    expect(cloud.model.provider).toBe("opencode.responses");
  });

  test("cloud tier falls back to local MLX without a DeepSeek key", () => {
    const config = loadCoreConfig({});
    const router = new ModelRouter(config);

    const status = router.getCloudStatus();
    expect(status.configured).toBe(false);
    expect(status.provider).toBe("none");

    const cloud = router.resolve("cloud-fast", "code");
    expect(cloud.isLocal).toBe(true);
  });

  test("only explicit image mode switches media analysis to PUP", async () => {
    const config = loadCoreConfig({});
    const router = new ModelRouter(config);
    router.checkLocalVLMHealth = async () => ({ ok: true, latencyMs: 1 });
    const session = {
      id: "s",
      title: "test",
      mode: "chat",
      modelTier: "local",
      workspacePath: "/tmp",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as const;
    const input = {
      platform: "cli" as const,
      content: "分析图片",
      attachments: [{ name: "test.png", mime: "image/png", data: "YQ==" }],
    };
    for (const localModelId of [undefined, ...config.MLX_MODELS, config.MLX_VLM_MODEL]) {
      const turn = await resolveTurnModel(router, session, { ...input, localModelId });
      expect(turn.pupAutoImage).toBe(false);
      expect(turn.resolved.provider).toBe("mlx-vlm");
      expect(turn.resolved.modelId).toBe(
        localModelId && localModelId !== config.MLX_VLM_MODEL
          ? localModelId
          : config.MLX_DEFAULT_MODEL,
      );
    }
    const image = await resolveTurnModel(router, session, { ...input, turnMode: "image" });
    expect(image.pupAutoImage).toBe(true);
    expect(image.resolved.modelId).toBe(config.MLX_VLM_MODEL);
  });

  test("stale FLUX defaults cannot select PUP for ordinary chat or code", () => {
    const config = loadCoreConfig({
      MLX_DEFAULT_MODEL: "mlx-community/flux-3-image-klein-pup-4bit",
    });
    const router = new ModelRouter(config);
    expect(router.resolve("local", "chat").modelId).toBe(config.MLX_MODELS[0]);
    expect(router.resolve("local", "code", config.MLX_VLM_MODEL).modelId).toBe(
      config.MLX_MODELS[0],
    );
  });

  test("resolveVision routes image mode to the mlx-vlm channel", () => {
    const config = loadCoreConfig({});
    const router = new ModelRouter(config);

    const vision = router.resolveVision();
    expect(vision.isLocal).toBe(true);
    expect(vision.provider).toBe("mlx-vlm");
    expect(vision.modelId).toBe(config.MLX_VLM_MODEL);
  });

  test("FLUX image models stay out of the model picker without affecting image mode", () => {
    const config = loadCoreConfig({
      MLX_MODELS: [
        "mlx-community/gemma-4-12B-it-8bit",
        "mlx-community/flux-3-image-klein-pup-4bit",
        "mlx-community/flux-3-image-klein-bf16",
      ].join(","),
    });
    const router = new ModelRouter(config);

    // Even if FLUX entries remain in MLX_MODELS (e.g. an older .env), the
    // local model list and selectable picker entries must exclude them.
    expect(config.MLX_MODELS).toContain(config.MLX_VLM_MODEL);
    const localIds = router.listLocalModels().map((m) => m.id);
    expect(localIds).not.toContain(config.MLX_VLM_MODEL);
    expect(localIds.some((id) => /flux/i.test(id))).toBe(false);
    const selectable = router
      .listSelectableModels()
      .filter((m) => m.tier === "local")
      .map((m) => m.modelId);
    expect(selectable).toEqual(["mlx-community/gemma-4-12B-it-8bit"]);

    // Image mode resolves the VLM channel directly, independent of the picker.
    const vision = router.resolveVision();
    expect(vision.isLocal).toBe(true);
    expect(vision.provider).toBe("mlx-vlm");
    expect(vision.modelId).toBe(config.MLX_VLM_MODEL);

    // Older clients may still send a hidden FLUX id as a chat override.
    const resolved = router.resolve("local", "chat", config.MLX_VLM_MODEL);
    expect(resolved.provider).toBe(localModelProvider(config, config.MLX_DEFAULT_MODEL));
    expect(resolved.modelId).toBe(config.MLX_DEFAULT_MODEL);

    // Gemma 26B uses the text channel by default.
    const defaultModel = router.resolve("local", "chat", config.MLX_DEFAULT_MODEL);
    expect(defaultModel.provider).toBe("mlx");
    expect(defaultModel.modelId).toBe(config.MLX_DEFAULT_MODEL);
    const text = router.resolve("local", "chat", "mlx-community/gemma-4-12B-it-8bit");
    expect(text.provider).toBe("mlx");
    expect(text.modelId).toBe("mlx-community/gemma-4-12B-it-8bit");

    // Default config no longer lists FLUX in MLX_MODELS at all.
    const defaults = loadCoreConfig({});
    expect(defaults.MLX_MODELS.some((id) => /flux/i.test(id))).toBe(false);
    expect(defaults.MLX_VLM_MODEL).toContain("flux");
  });

  test("MLXSerialQueue executes concurrent local jobs strictly one at a time", async () => {
    const queue = new MLXSerialQueue();
    let inFlight = 0;
    let maxObservedConcurrency = 0;
    const order: string[] = [];

    const makeJob = (label: string, ms: number) =>
      queue.enqueue(label, async () => {
        inFlight += 1;
        maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight);
        order.push(`start:${label}`);
        await Bun.sleep(ms);
        order.push(`end:${label}`);
        inFlight -= 1;
        return label;
      });

    const results = await Promise.all([makeJob("A", 20), makeJob("B", 15), makeJob("C", 10)]);
    expect(results).toEqual(["A", "B", "C"]);
    expect(maxObservedConcurrency).toBe(1);
    expect(order).toEqual(["start:A", "end:A", "start:B", "end:B", "start:C", "end:C"]);
  });

  test("MLXSerialQueue supports nested re-entrant calls without deadlocking", async () => {
    const queue = new MLXSerialQueue();
    const out = await queue.enqueue("outer-chat", async () => {
      const inner = await queue.enqueue("nested-workflow", async () => "inner-ok");
      return `outer:${inner}`;
    });
    expect(out).toBe("outer:inner-ok");
  });
});

describe("injectMlxSampling", () => {
  const calls: Array<Record<string, unknown> | null> = [];

  function makeWrappedFetch(penaltyEnv?: Record<string, string>) {
    const stub: typeof fetch = (async (_input: unknown, init?: RequestInit) => {
      let parsed: Record<string, unknown> | null = null;
      if (typeof init?.body === "string") {
        try {
          parsed = JSON.parse(init.body) as Record<string, unknown>;
        } catch {
          parsed = null;
        }
      }
      calls.push(parsed);
      return new Response("{}");
    }) as typeof fetch;
    const original = globalThis.fetch;
    globalThis.fetch = stub;
    const config = loadCoreConfig(penaltyEnv ?? {});
    const wrapped = injectMlxSampling(config);
    globalThis.fetch = original;
    return wrapped;
  }

  test("injects repetition sampling into responses POST bodies", async () => {
    const wrapped = makeWrappedFetch();
    await wrapped("http://127.0.0.1:8081/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gemma", input: [] }),
    });
    const body = calls[calls.length - 1];
    expect(body?.repetition_penalty).toBe(1.1);
    expect(body?.repetition_context_size).toBe(64);
    expect(body?.model).toBe("gemma");
  });

  test("keeps caller-supplied sampling values untouched", async () => {
    const wrapped = makeWrappedFetch();
    await wrapped("http://127.0.0.1:8081/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gemma", repetition_penalty: 1.3 }),
    });
    const body = calls[calls.length - 1];
    expect(body?.repetition_penalty).toBe(1.3);
    expect(body?.repetition_context_size).toBe(64);
  });

  test("passes through non-responses requests and non-JSON bodies", async () => {
    const wrapped = makeWrappedFetch();
    await wrapped("http://127.0.0.1:8081/v1/models", { method: "GET" });
    await wrapped("http://127.0.0.1:8081/v1/responses", {
      method: "POST",
      body: "not-json{{{",
    });
    const [modelsCall, badJsonCall] = calls.slice(-2);
    expect(modelsCall).toBe(null);
    expect(badJsonCall).toBe(null);
  });

  test("honors config overrides for the penalty and context size", async () => {
    const wrapped = makeWrappedFetch({
      MLX_REPETITION_PENALTY: "1.2",
      MLX_REPETITION_CONTEXT_SIZE: "128",
    });
    await wrapped("http://127.0.0.1:8081/v1/responses", {
      method: "POST",
      body: JSON.stringify({ model: "gemma", input: [] }),
    });
    const body = calls[calls.length - 1];
    expect(body?.repetition_penalty).toBe(1.2);
    expect(body?.repetition_context_size).toBe(128);
  });
});
