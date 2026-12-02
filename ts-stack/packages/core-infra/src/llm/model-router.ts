import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV1 } from "ai";
import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";
import type { CoreConfig } from "../config.ts";
import { MLXSerialQueue, type QueuePriority } from "./mlx-queue.ts";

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
