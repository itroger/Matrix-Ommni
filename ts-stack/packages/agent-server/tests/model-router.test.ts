import { describe, expect, test } from "bun:test";
import { loadCoreConfig, MLXSerialQueue, ModelRouter } from "@matrix-agent/core-infra";
import { ModelTierSchema } from "@matrix-agent/shared-types";

describe("ModelTier contract, ModelRouter & MLXSerialQueue", () => {
  test("ModelTierSchema strictly excludes legacy auto tier", () => {
    expect(ModelTierSchema.safeParse("local").success).toBe(true);
    expect(ModelTierSchema.safeParse("cloud-fast").success).toBe(true);
    expect(ModelTierSchema.safeParse("cloud-reasoning").success).toBe(true);
    expect(ModelTierSchema.safeParse("auto").success).toBe(false);
  });

  test("ModelRouter lists only explicit MLX and cloud models", () => {
    const config = loadCoreConfig({
      DEEPSEEK_API_KEY: "test-deepseek-key",
    });
    const router = new ModelRouter(config);

    const chatModels = router.listSelectableModels("chat");
    expect(chatModels.map((m) => m.tier)).toEqual(["local", "local", "cloud-fast"]);
    const localChatModels = chatModels.filter((m) => m.tier === "local");
    expect(localChatModels.map((m) => m.modelId)).toEqual(config.MLX_MODELS);
    expect(localChatModels.find((m) => m.default)?.modelId).toBe(config.MLX_FAST_MODEL);
    expect(router.listSelectableModels("code").find((m) => m.default)?.modelId).toBe(
      config.MLX_DEFAULT_MODEL,
    );

    const localChat = router.resolve("local", "chat");
    expect(localChat.isLocal).toBe(true);
    expect(localChat.modelId).toBe(config.MLX_FAST_MODEL);

    const localCode = router.resolve("local", "code");
    expect(localCode.isLocal).toBe(true);
    expect(localCode.modelId).toBe(config.MLX_DEFAULT_MODEL);

    const overridden = router.resolve("local", "chat", config.MLX_DEFAULT_MODEL);
    expect(overridden.isLocal).toBe(true);
    expect(overridden.modelId).toBe(config.MLX_DEFAULT_MODEL);

    const cloud = router.resolve("cloud-fast", "code");
    expect(cloud.isLocal).toBe(false);
    expect(cloud.provider).toBe("deepseek");
    expect(cloud.modelId).toBe(config.DEEPSEEK_MODEL);
  });

  test("OpenCode Zen takes precedence over DeepSeek when configured", () => {
    const config = loadCoreConfig({
      OPENCODE_ZEN_API_KEY: "test-zen-key",
      OPENCODE_ZEN_MODEL: "glm-5.3",
      DEEPSEEK_API_KEY: "test-deepseek-key",
    });
    const router = new ModelRouter(config);

    const status = router.getCloudStatus();
    expect(status.configured).toBe(true);
    expect(status.provider).toBe("opencode-zen");
    expect(status.model).toBe("glm-5.3");
    expect(status.baseUrl).toBe("https://opencode.ai/zen/v1");

    const cloud = router.resolve("cloud-fast", "code");
    expect(cloud.isLocal).toBe(false);
    expect(cloud.provider).toBe("opencode-zen");
    expect(cloud.modelId).toBe("glm-5.3");

    const selectable = router.listSelectableModels("code");
    const cloudEntry = selectable.find((m) => m.tier === "cloud-fast");
    expect(cloudEntry?.source).toBe("OpenCode Go");
    expect(cloudEntry?.configured).toBe(true);
  });

  test("Zen catalog lists all chat models and validates per-turn cloud selection", async () => {
    const originalFetch = globalThis.fetch;
    const catalog = {
      data: [
        {
          id: "glm-5.3",
          type: "chat",
          name: "GLM-5.3",
          limit: { context: 1_000_000, output: 65_536 },
          modalities: { input: ["text"] },
          capabilities: { tools: true },
        },
        { id: "claude-sonnet-5", type: "chat", name: "Claude Sonnet 5", limit: { context: 1_000_000 } },
        { id: "text-embedding-3-small", type: "embedding" },
        { id: "grok-imagine-video-1.5", type: "video" },
      ],
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify(catalog), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    try {
      const config = loadCoreConfig({
        OPENCODE_ZEN_API_KEY: "test-zen-key",
        OPENCODE_ZEN_MODEL: "glm-5.3",
      });
      const router = new ModelRouter(config);

      const cloudModels = await router.listCloudCatalogModels();
      // Non-chat kinds (embedding / video) are filtered out; the configured
      // default stays first and flagged.
      expect(cloudModels.map((m) => m.modelId)).toEqual(["glm-5.3", "claude-sonnet-5"]);
      expect(cloudModels[0]?.default).toBe(true);
      expect(cloudModels[0]?.contextWindow).toBe(1_000_000);
      expect(cloudModels[0]?.supportsTools).toBe(true);
      expect(cloudModels[1]?.default).toBe(false);

      // Per-turn selection: a catalog id is honored...
      const picked = router.resolve("cloud-fast", "code", undefined, "claude-sonnet-5");
      expect(picked.provider).toBe("opencode-zen");
      expect(picked.modelId).toBe("claude-sonnet-5");
      // ...unknown ids fall back to the configured default.
      const unknown = router.resolve("cloud-fast", "code", undefined, "no-such-model");
      expect(unknown.modelId).toBe("glm-5.3");
      // Omitting the override keeps the default.
      const implicit = router.resolve("cloud-fast", "code");
      expect(implicit.modelId).toBe("glm-5.3");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("DeepSeek ignores non-default cloud overrides", () => {
    const config = loadCoreConfig({ DEEPSEEK_API_KEY: "test-deepseek-key" });
    const router = new ModelRouter(config);
    expect(router.resolve("cloud-fast", "code", undefined, "deepseek-chat").modelId).toBe(
      config.DEEPSEEK_MODEL,
    );
    expect(router.resolve("cloud-fast", "code", undefined, config.DEEPSEEK_MODEL).modelId).toBe(
      config.DEEPSEEK_MODEL,
    );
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
