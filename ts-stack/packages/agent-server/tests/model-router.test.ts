import { describe, expect, test } from "bun:test";
import {
  loadCoreConfig,
  MLXSerialQueue,
  mlxCompatFetch,
  ModelRouter,
  rewriteMlxSseLine,
} from "@matrix-agent/core-infra";
import { ModelTierSchema } from "@matrix-agent/shared-types";

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("mlx SSE reasoning → reasoning_content rewrite", () => {
  test("rewrites streaming delta.reasoning and drops the original key", () => {
    const out = rewriteMlxSseLine(
      'data: {"choices":[{"index":0,"delta":{"reasoning":"thinking"}}]}',
    );
    expect(out).toBe(
      'data: {"choices":[{"index":0,"delta":{"reasoning_content":"thinking"}}]}',
    );
  });

  test("rewrites non-streaming message.reasoning too", () => {
    const out = rewriteMlxSseLine(
      'data: {"choices":[{"message":{"role":"assistant","reasoning":"plan"}}]}',
    );
    expect(JSON.parse(out.slice(5))).toEqual({
      choices: [{ message: { role: "assistant", reasoning_content: "plan" } }],
    });
  });

  test("preserves an existing reasoning_content instead of clobbering it", () => {
    const line =
      'data: {"choices":[{"delta":{"reasoning":"ignored","reasoning_content":"kept"}}]}';
    expect(rewriteMlxSseLine(line)).toBe(line);
  });

  test("passes through CRLF, DONE, non-data and malformed lines untouched", () => {
    const crlf = 'data: {"choices":[{"delta":{"reasoning":"x"}}]}\r';
    expect(rewriteMlxSseLine(crlf)).toBe(
      'data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\r',
    );

    for (const line of [
      "data: [DONE]",
      ": keep-alive comment",
      "event: message",
      'data: {"choices":[]}',
      "data: {not json}",
      "",
    ]) {
      expect(rewriteMlxSseLine(line)).toBe(line);
    }
  });

  test("mlxCompatFetch rebuilds SSE lines split across network chunks", async () => {
    const originalFetch = globalThis.fetch;
    const payload =
      'data: {"choices":[{"delta":{"reasoning":"split across chunks"}}]}\n\n' +
      "data: [DONE]\n\n";
    // Split in the middle of the JSON payload to exercise the line buffer.
    const cut = 30;
    globalThis.fetch = (async () =>
      sseResponse([payload.slice(0, cut), payload.slice(cut)])) as typeof fetch;

    try {
      const res = await mlxCompatFetch("http://mlx.test/v1/chat/completions");
      const text = await res.text();
      expect(text).toContain('"reasoning_content":"split across chunks"');
      expect(text).not.toContain('"reasoning":');
      expect(text).toContain("data: [DONE]");
      // Blank line separators survive the rewrite.
      expect(text).toContain("}\n\ndata: [DONE]");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("mlxCompatFetch rewrites a final line that has no trailing newline", async () => {
    const originalFetch = globalThis.fetch;
    const payload = 'data: {"choices":[{"delta":{"reasoning":"tail"}}]}';
    globalThis.fetch = (async () => sseResponse([payload])) as typeof fetch;

    try {
      const res = await mlxCompatFetch("http://mlx.test/v1/chat/completions");
      const text = await res.text();
      expect(text).toBe('data: {"choices":[{"delta":{"reasoning_content":"tail"}}]}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("mlxCompatFetch leaves non-SSE responses untouched", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response('{"reasoning":"json-body"}', {
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    try {
      const res = await mlxCompatFetch("http://mlx.test/v1/models");
      expect(await res.text()).toBe('{"reasoning":"json-body"}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("ModelTier contract, ModelRouter & MLXSerialQueue", () => {
  test("ModelTierSchema strictly excludes legacy auto tier", () => {
    expect(ModelTierSchema.safeParse("local").success).toBe(true);
    expect(ModelTierSchema.safeParse("cloud-fast").success).toBe(true);
    expect(ModelTierSchema.safeParse("cloud-reasoning").success).toBe(false);
    expect(ModelTierSchema.safeParse("auto").success).toBe(false);
  });

  test("ModelRouter rejects the removed auto tier instead of normalizing it", () => {
    const router = new ModelRouter(loadCoreConfig({}));
    expect(() => router.normalizeTier("auto" as never, "code")).toThrow("Unsupported model tier");
  });

  test("ModelRouter lists only explicit MLX and cloud models", () => {
    const config = loadCoreConfig({
      DEEPSEEK_API_KEY: "test-deepseek-key",
    });
    const router = new ModelRouter(config);

    const chatModels = router.listSelectableModels("chat");
    expect(chatModels.map((m) => m.tier)).toEqual([
      "local",
      "local",
      "local",
      "local",
      "cloud-fast",
    ]);
    const localChatModels = chatModels.filter((m) => m.tier === "local");
    expect(localChatModels.map((m) => m.modelId)).toEqual(config.MLX_MODELS);
    expect(localChatModels.find((m) => m.default)?.modelId).toBe(config.MLX_DEFAULT_MODEL);
    expect(router.listSelectableModels("code").find((m) => m.default)?.modelId).toBe(
      config.MLX_DEFAULT_MODEL,
    );

    const localChat = router.resolve("local", "chat");
    expect(localChat.isLocal).toBe(true);
    expect(localChat.modelId).toBe(config.MLX_DEFAULT_MODEL);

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

    const selectable = router.listSelectableModels("code");
    const cloudEntry = selectable.find((m) => m.tier === "cloud-fast");
    expect(cloudEntry?.source).toBe("DeepSeek");
    expect(cloudEntry?.configured).toBe(true);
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

  test("resolveVision routes multimodal local turns to the mlx-vlm channel", () => {
    const config = loadCoreConfig({});
    const router = new ModelRouter(config);

    const vision = router.resolveVision();
    expect(vision.isLocal).toBe(true);
    expect(vision.provider).toBe("mlx-vlm");
    expect(vision.modelId).toBe(config.MLX_VLM_MODEL);
  });

  test("selecting the VLM channel model in the picker routes turns through mlx-vlm", () => {
    const config = loadCoreConfig({});
    const router = new ModelRouter(config);

    // MLX_VLM_MODEL stays listed in MLX_MODELS so the web picker can offer it,
    // but turns must reach `mlx_vlm.server` (:8083), not the text-only :8080.
    expect(config.MLX_MODELS).toContain(config.MLX_VLM_MODEL);

    const resolved = router.resolve("local", "chat", config.MLX_VLM_MODEL);
    expect(resolved.isLocal).toBe(true);
    expect(resolved.provider).toBe("mlx-vlm");
    expect(resolved.modelId).toBe(config.MLX_VLM_MODEL);

    // Regular MLX_MODELS keep routing through the text channel.
    const text = router.resolve("local", "chat", config.MLX_DEFAULT_MODEL);
    expect(text.provider).toBe("mlx");
    expect(text.modelId).toBe(config.MLX_DEFAULT_MODEL);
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
