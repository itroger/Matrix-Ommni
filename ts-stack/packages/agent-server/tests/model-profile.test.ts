import { describe, expect, test } from "bun:test";
import { loadCoreConfig, ModelRouter, resolveModelProfile } from "@matrix-agent/core-infra";
import {
  computeContextBudget,
  estimateTextTokens,
  estimateToolSchemaTokens,
  resolveMaxOutputTokens,
} from "../src/mastra/context/context-budget.ts";

describe("local model capability profiles", () => {
  test("resolves built-in local profiles with conservative tool/context limits", () => {
    const e4b = resolveModelProfile({
      modelId: "mlx-community/gemma-4-e4b-it-OptiQ-4bit",
      provider: "mlx",
      fallbackContextWindow: 32_768,
      fallbackMaxOutputTokens: 8_192,
    });
    expect(e4b.contextWindow).toBe(32_768);
    expect(e4b.maxOutputTokens).toBe(4_096);
    expect(e4b.supportsTools).toBe(true);
    expect(e4b.toolCallFormat).toBe("native");
    expect(e4b.maxTools).toBe(8);
    expect(e4b.source).toBe("builtin");

    const pup = resolveModelProfile({
      modelId: "mlx-community/flux-3-image-klein-pup-4bit",
      provider: "mlx-vlm",
    });
    expect(pup.supportsTools).toBe(false);
    expect(pup.maxTools).toBe(0);
    expect(pup.supportsVision).toBe(true);
    expect(pup.supportsAudio).toBe(true);
  });

  test("provider /models metadata overrides built-in fields", () => {
    const profile = resolveModelProfile({
      modelId: "custom-local-model",
      provider: "mlx",
      metadata: {
        contextWindow: 65_536,
        maxOutputTokens: 2_048,
        inputModalities: ["text", "image"],
        supportsTools: false,
      },
      fallbackContextWindow: 16_384,
      fallbackMaxOutputTokens: 4_096,
    });
    expect(profile.contextWindow).toBe(65_536);
    expect(profile.maxOutputTokens).toBe(2_048);
    expect(profile.supportsVision).toBe(true);
    expect(profile.supportsTools).toBe(false);
    expect(profile.maxTools).toBe(0);
    expect(profile.toolCallFormat).toBe("none");
    expect(profile.source).toBe("provider");
  });

  test("ModelRouter attaches profiles and fetches cached provider metadata", async () => {
    const config = loadCoreConfig({
      DEEPSEEK_API_KEY: "test-key",
      MLX_CONTEXT_WINDOW: "16384",
    });
    const router = new ModelRouter(config);
    const local = router.resolve("local", "chat");
    expect(local.profile?.id).toBe(config.MLX_DEFAULT_MODEL);
    expect(local.profile?.supportsTools).toBe(true);
    expect(local.profile?.supportsVision).toBe(true);
    expect(local.profile?.supportsAudio).toBe(false);

    const vlm = router.resolveVision();
    expect(vlm.provider).toBe("mlx-vlm");
    expect(vlm.profile?.supportsTools).toBe(false);

    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input));
      return new Response(
        JSON.stringify({
          data: [
            {
              id: config.MLX_DEFAULT_MODEL,
              context_window: 65_536,
              max_output_tokens: 3_072,
              input_modalities: ["text"],
              capabilities: { tools: true },
            },
          ],
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    try {
      const profile = await router.getModelProfile(local.provider, config.MLX_DEFAULT_MODEL, {
        refresh: true,
      });
      expect(profile.contextWindow).toBe(65_536);
      expect(profile.maxOutputTokens).toBe(3_072);
      expect(profile.source).toBe("provider");
      // Cached result is reused without another network request.
      const cached = await router.getModelProfile(local.provider, config.MLX_DEFAULT_MODEL);
      expect(cached.contextWindow).toBe(65_536);
      expect(requests).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("dynamic context budget", () => {
  test("estimates CJK and ASCII tokens deterministically", () => {
    expect(estimateTextTokens("")).toBe(0);
    expect(estimateTextTokens("hello world")).toBeGreaterThan(0);
    expect(estimateTextTokens("统一内存管理")).toBeGreaterThanOrEqual(4);
    expect(
      estimateToolSchemaTokens({
        memory_save_fact: { name: "memory_save_fact", description: "保存事实" },
      }),
    ).toBeGreaterThan(110);
  });

  test("scales prompt budget with profile window, output, instructions and tools", () => {
    const local = resolveModelProfile({
      modelId: "mlx-community/gemma-4-e4b-it-OptiQ-4bit",
      provider: "mlx",
      fallbackContextWindow: 32_768,
      fallbackMaxOutputTokens: 4_096,
    });
    const cloud = resolveModelProfile({
      modelId: "deepseek-flash",
      provider: "deepseek",
      fallbackContextWindow: 1_048_576,
      fallbackMaxOutputTokens: 393_216,
    });

    const localBudget = computeContextBudget({
      profile: local,
      instructions: "You are a helpful assistant.",
      tools: { a: { name: "a", description: "tool a" } },
      requestedMaxOutputTokens: 4_096,
    });
    expect(localBudget.reservedOutputTokens).toBe(4_096);
    expect(localBudget.promptTokenLimit).toBeLessThan(32_768);
    expect(localBudget.promptTokenLimit).toBeGreaterThan(1_024);
    expect(localBudget.promptTokenLimit).toBeLessThan(
      computeContextBudget({
        profile: local,
        instructions: "short",
        requestedMaxOutputTokens: 4_096,
      }).promptTokenLimit,
    );

    const cloudBudget = computeContextBudget({
      profile: cloud,
      requestedMaxOutputTokens: 8_192,
    });
    expect(cloudBudget.promptTokenLimit).toBeGreaterThan(localBudget.promptTokenLimit);
    expect(resolveMaxOutputTokens(local, 1_048_576)).toBe(local.maxOutputTokens);
    expect(resolveMaxOutputTokens(cloud, 8_192)).toBe(8_192);

    const withMemoryReserve = computeContextBudget({
      profile: local,
      instructions: "You are a helpful assistant.",
      tools: { a: { name: "a", description: "tool a" } },
      requestedMaxOutputTokens: 4_096,
      memoryReserveTokens: 1024,
    });
    expect(localBudget.promptTokenLimit - withMemoryReserve.promptTokenLimit).toBe(1024);
    expect(withMemoryReserve.memoryReserveTokens).toBe(1024);
  });

  test("never collapses prompt budget below a safe floor", () => {
    const tiny = resolveModelProfile({
      modelId: "tiny",
      provider: "mlx",
      overrides: { contextWindow: 4_096, maxOutputTokens: 4_096 },
    });
    const budget = computeContextBudget({
      profile: tiny,
      instructions: "x".repeat(50_000),
    });
    expect(budget.promptTokenLimit).toBe(1_024);
  });
});
