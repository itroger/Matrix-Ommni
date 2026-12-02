import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV1 } from "ai";
import type { InteractionMode, Message, ModelTier } from "@matrix-agent/shared-types";
import type { CoreConfig } from "../config.ts";
import { MLXSerialQueue, type QueuePriority } from "./mlx-queue.ts";

/**
 * Normalizes `mlx_lm.server` SSE chunks so `"reasoning":` (used by mlx-lm for Gemma 4 / QwQ)
 * is mapped to `"reasoning_content":` expected by `@ai-sdk/openai-compatible`.
 */
const mlxCompatFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const res = await globalThis.fetch(input, init);
  const contentType = res.headers.get("content-type") ?? "";
  if (!res.body || !contentType.includes("text/event-stream")) {
    return res;
  }

  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const transformed = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = decoder.decode(chunk, { stream: true });
        const normalized = text.replace(/"reasoning":/g, '"reasoning_content":');
        controller.enqueue(encoder.encode(normalized));
      },
      flush(controller) {
        const tail = decoder.decode();
        if (tail) {
          controller.enqueue(encoder.encode(tail.replace(/"reasoning":/g, '"reasoning_content":')));
        }
      },
    }),
  );

  return new Response(transformed, {
    status: res.status,
    statusText: res.statusText,
    headers: res.headers,
  });
}) as typeof globalThis.fetch;

/**
 * Prepares multi-turn history for strict chat templates (e.g. Gemma 4):
 * - Drops empty messages left by failed/aborted turns
 * - Merges consecutive same-role messages so roles strictly alternate user / assistant
 * - Ensures the conversation starts with a user message
 */
export function sanitizeConversationHistory(
  history: Message[],
): Array<{ role: "user" | "assistant"; content: string }> {
  const cleaned: Array<{ role: "user" | "assistant"; content: string }> = [];

  for (const msg of history) {
    if (msg.role === "system") continue;
    const text = msg.content.trim();
    if (!text) continue;
    const role: "user" | "assistant" = msg.role === "user" ? "user" : "assistant";

    const prev = cleaned[cleaned.length - 1];
    if (!prev) {
      if (role === "assistant") continue;
      cleaned.push({ role, content: text });
    } else if (prev.role === role) {
      prev.content = `${prev.content}\n\n${text}`;
    } else {
      cleaned.push({ role, content: text });
    }
  }

  return cleaned;
}

export interface ResolvedModel {
  provider: "mlx" | "anthropic" | "deepseek";
  modelId: string;
  isLocal: boolean;
  model: LanguageModelV1;
}

export class ModelRouter {
  private readonly config: CoreConfig;
  public readonly mlxQueue: MLXSerialQueue;

  private readonly mlxProvider;
  private readonly anthropicProvider;
  private readonly deepseekProvider;

  constructor(config: CoreConfig, mlxQueue = new MLXSerialQueue()) {
    this.config = config;
    this.mlxQueue = mlxQueue;

    this.mlxProvider = createOpenAICompatible({
      name: "mlx-lm",
      baseURL: config.MLX_BASE_URL,
      apiKey: "mlx-local",
      fetch: mlxCompatFetch,
    });

    this.anthropicProvider = config.ANTHROPIC_API_KEY
      ? createAnthropic({ apiKey: config.ANTHROPIC_API_KEY })
      : null;

    this.deepseekProvider = config.DEEPSEEK_API_KEY
      ? createOpenAICompatible({
          name: "deepseek",
          baseURL: config.DEEPSEEK_BASE_URL,
          apiKey: config.DEEPSEEK_API_KEY,
        })
      : null;
  }

  /**
   * Lists configured local MLX models (primary + fast).
   */
  listLocalModels(): Array<{ id: string; role: "primary" | "fast" }> {
    const models = this.config.MLX_MODELS;
    return models.map((id) => ({
      id,
      role: id === this.config.MLX_FAST_MODEL ? "fast" : "primary",
    }));
  }

  /**
   * Resolves a Vercel AI SDK LanguageModelV1 for the requested tier and interaction mode.
   * When `overrideModelId` matches a configured MLX model, routes directly to it under the MLX serial queue.
   */
  resolve(tier: ModelTier, mode: InteractionMode, overrideModelId?: string): ResolvedModel {
    if (overrideModelId && this.config.MLX_MODELS.includes(overrideModelId)) {
      return this.localModel(overrideModelId);
    }

    if (tier === "local") {
      // Use Gemma 4 26B A4B for Code Mode and Gemma 4 E4B OptiQ for fast Chat Mode by default
      const targetModel =
        mode === "chat" ? this.config.MLX_FAST_MODEL : this.config.MLX_DEFAULT_MODEL;
      return this.localModel(targetModel);
    }

    if (tier === "cloud-reasoning") {
      if (this.anthropicProvider) {
        return {
          provider: "anthropic",
          modelId: this.config.ANTHROPIC_DEFAULT_MODEL,
          isLocal: false,
          model: this.anthropicProvider(this.config.ANTHROPIC_DEFAULT_MODEL),
        };
      }
      if (this.deepseekProvider) {
        return {
          provider: "deepseek",
          modelId: this.config.DEEPSEEK_DEFAULT_MODEL,
          isLocal: false,
          model: this.deepseekProvider(this.config.DEEPSEEK_DEFAULT_MODEL),
        };
      }
      return this.localModel(this.config.MLX_DEFAULT_MODEL);
    }

    if (tier === "cloud-fast") {
      if (this.deepseekProvider) {
        return {
          provider: "deepseek",
          modelId: this.config.DEEPSEEK_DEFAULT_MODEL,
          isLocal: false,
          model: this.deepseekProvider(this.config.DEEPSEEK_DEFAULT_MODEL),
        };
      }
      if (this.anthropicProvider) {
        return {
          provider: "anthropic",
          modelId: this.config.ANTHROPIC_DEFAULT_MODEL,
          isLocal: false,
          model: this.anthropicProvider(this.config.ANTHROPIC_DEFAULT_MODEL),
        };
      }
      return this.localModel(this.config.MLX_FAST_MODEL);
    }

    // tier === "auto":
    // Prefer Claude for heavy Code Mode reasoning when configured; otherwise use Gemma 4 26B A4B for Code
    // and Gemma 4 E4B OptiQ for snappy local Chat Mode.
    if (mode === "code") {
      if (this.anthropicProvider) {
        return {
          provider: "anthropic",
          modelId: this.config.ANTHROPIC_DEFAULT_MODEL,
          isLocal: false,
          model: this.anthropicProvider(this.config.ANTHROPIC_DEFAULT_MODEL),
        };
      }
      return this.localModel(this.config.MLX_DEFAULT_MODEL);
    }

    return this.localModel(this.config.MLX_FAST_MODEL);
  }

  private localModel(modelId = this.config.MLX_DEFAULT_MODEL): ResolvedModel {
    return {
      provider: "mlx",
      modelId,
      isLocal: true,
      model: this.mlxProvider(modelId),
    };
  }

  /**
   * Wraps execution through `MLXSerialQueue` when targeting local `mlx_lm.server`,
   * while allowing cloud API calls to run concurrently without blocking local GPU memory.
   */
  async executeWithGuard<T>(
    resolved: ResolvedModel,
    label: string,
    fn: () => Promise<T>,
    options?: { priority?: QueuePriority; signal?: AbortSignal },
  ): Promise<T> {
    if (!resolved.isLocal) {
      return fn();
    }
    return this.mlxQueue.enqueue(label, fn, options);
  }

  /**
   * Checks whether local `mlx_lm.server` (:8080) is reachable.
   */
  async checkLocalMLXHealth(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const start = Date.now();
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2500);
      const res = await fetch(`${this.config.MLX_BASE_URL.replace(/\/+$/, "")}/models`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      return {
        ok: res.ok,
        latencyMs: Date.now() - start,
        error: res.ok ? undefined : `HTTP ${res.status}`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
