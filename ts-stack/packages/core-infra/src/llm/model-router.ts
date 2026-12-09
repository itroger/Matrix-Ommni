import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV2 } from "@ai-sdk/provider";
import type { InteractionMode, Message, ModelTier } from "@matrix-agent/shared-types";
import type { CoreConfig } from "../config.ts";
import { MLXSerialQueue, type QueuePriority } from "./mlx-queue.ts";

function rewriteMlxSseLine(line: string): string {
  const hasCarriageReturn = line.endsWith("\r");
  const cleanLine = hasCarriageReturn ? line.slice(0, -1) : line;
  if (!cleanLine.startsWith("data:")) return line;
  const raw = cleanLine.slice(5).trim();
  if (!raw || raw === "[DONE]") return line;
  try {
    const parsed = JSON.parse(raw) as {
      choices?: Array<{
        delta?: Record<string, unknown>;
        message?: Record<string, unknown>;
      }>;
    };
    if (!Array.isArray(parsed.choices)) return line;
    let modified = false;
    for (const choice of parsed.choices) {
      for (const target of [choice?.delta, choice?.message]) {
        if (
          target &&
          typeof target === "object" &&
          "reasoning" in target &&
          !("reasoning_content" in target)
        ) {
          target.reasoning_content = target.reasoning;
          delete target.reasoning;
          modified = true;
        }
      }
    }
    if (!modified) return line;
    return `data: ${JSON.stringify(parsed)}${hasCarriageReturn ? "\r" : ""}`;
  } catch {
    return line;
  }
}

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
  let buffer = "";
  const transformed = res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        if (lines.length > 0) {
          const out = `${lines.map(rewriteMlxSseLine).join("\n")}\n`;
          controller.enqueue(encoder.encode(out));
        }
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer.length > 0) {
          controller.enqueue(encoder.encode(rewriteMlxSseLine(buffer)));
          buffer = "";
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
  provider: "mlx" | "mlx-vlm" | "deepseek";
  modelId: string;
  isLocal: boolean;
  model: LanguageModelV2;
}

/** The active cloud source: DeepSeek (the only supported cloud provider). */
export type CloudSource = "deepseek";

export class ModelRouter {
  private readonly config: CoreConfig;
  public readonly mlxQueue: MLXSerialQueue;

  private readonly mlxProvider;
  private readonly mlxVlmProvider;
  private readonly cloudProvider;

  private readonly cloudSource: CloudSource | null;
  private readonly cloudModelId: string;
  private readonly cloudBaseUrl: string;
  private readonly cloudApiKey: string;

  constructor(config: CoreConfig, mlxQueue = new MLXSerialQueue()) {
    this.config = config;
    this.mlxQueue = mlxQueue;

    this.mlxProvider = createOpenAICompatible({
      name: "mlx-lm",
      baseURL: config.MLX_BASE_URL,
      apiKey: "mlx-local",
      fetch: mlxCompatFetch,
    });

    // Vision channel: `mlx_lm.server` is text-only, so local image inputs go
    // through `mlx_vlm.server`'s OpenAI-compatible endpoint instead. The same
    // `mlxCompatFetch` reasoning rewrite applies to its SSE stream.
    this.mlxVlmProvider = createOpenAICompatible({
      name: "mlx-vlm",
      baseURL: config.MLX_VLM_BASE_URL,
      apiKey: "mlx-local",
      fetch: mlxCompatFetch,
    });

    // Cloud routing: DeepSeek direct API only (OpenAI-compatible, so the
    // standard AI SDK provider reaches it). `mlxCompatFetch` is intentionally
    // not applied here: the endpoint already streams `reasoning_content`, and
    // rewriting `"reasoning":` could corrupt legitimate JSON in code/text deltas.
    const deepseekKey = config.DEEPSEEK_API_KEY?.trim();
    if (deepseekKey) {
      this.cloudSource = "deepseek";
      this.cloudModelId = config.DEEPSEEK_MODEL;
      this.cloudBaseUrl = config.DEEPSEEK_BASE_URL;
      this.cloudApiKey = deepseekKey;
      this.cloudProvider = createOpenAICompatible({
        name: "deepseek",
        baseURL: config.DEEPSEEK_BASE_URL,
        apiKey: deepseekKey,
      });
    } else {
      this.cloudSource = null;
      this.cloudModelId = config.DEEPSEEK_MODEL;
      this.cloudBaseUrl = config.DEEPSEEK_BASE_URL;
      this.cloudApiKey = "";
      this.cloudProvider = null;
    }
  }

  getCloudStatus(): {
    configured: boolean;
    baseUrl: string;
    model: string;
    provider: CloudSource | "none";
  } {
    return {
      configured: Boolean(this.cloudProvider),
      baseUrl: this.cloudBaseUrl,
      model: this.cloudModelId,
      provider: this.cloudSource ?? "none",
    };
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
   * Lists explicitly selectable models across local MLX and the direct DeepSeek API (no "auto" tier).
   *
   * All configured MLX models are exposed (not just the mode's default) so
   * the UI can offer 12B / 26B / E4B in the same picker; `default` marks the one
   * the mode boots with when the user has not chosen explicitly (both chat and
   * code boot with MLX_DEFAULT_MODEL).
   */
  listSelectableModels(mode: InteractionMode): Array<{
    tier: "local" | "cloud-fast";
    provider: "mlx" | "deepseek";
    source: "MLX" | "DeepSeek";
    modelId: string;
    configured: boolean;
    role?: "primary" | "fast";
    default?: boolean;
  }> {
    const defaultLocalModelId = this.config.MLX_DEFAULT_MODEL;
    return [
      ...this.config.MLX_MODELS.map((modelId) => ({
        tier: "local" as const,
        provider: "mlx" as const,
        source: "MLX" as const,
        modelId,
        configured: true,
        role: modelId === this.config.MLX_FAST_MODEL ? ("fast" as const) : ("primary" as const),
        default: modelId === defaultLocalModelId,
      })),
      {
        tier: "cloud-fast" as const,
        provider: "deepseek" as const,
        source: "DeepSeek" as const,
        modelId: this.cloudModelId,
        configured: Boolean(this.cloudProvider),
      },
    ];
  }

  /**
   * Normalizes a requested model tier into an explicit `"local"` or `"cloud-fast"` tier
   * (also safely falling back if an older DB record still stores legacy `"auto"`).
   */
  normalizeTier(tier: ModelTier | string | undefined, mode: InteractionMode): "local" | "cloud-fast" {
    if (tier === "cloud-fast" || tier === "cloud-reasoning") {
      return this.cloudProvider ? "cloud-fast" : "local";
    }
    if (tier === "local") {
      return "local";
    }
    return mode === "code" && this.cloudProvider ? "cloud-fast" : "local";
  }

  /**
   * Resolves a Vercel AI SDK LanguageModelV2 for the requested tier and interaction mode.
   * When `overrideModelId` matches a configured MLX model, routes directly to it under the MLX serial queue.
   * A model that also backs the VLM channel (`MLX_VLM_MODEL`, e.g. the FLUX 3
   * Klein PUP) is served by `mlx_vlm.server`, not the text-only `mlx_lm.server`.
   * Cloud turns always use the configured default DeepSeek model
   * (`DEEPSEEK_MODEL`); per-message cloud model selection has been removed.
   */
  resolve(
    tier: ModelTier,
    mode: InteractionMode,
    overrideModelId?: string,
  ): ResolvedModel {
    if (overrideModelId && this.config.MLX_MODELS.includes(overrideModelId)) {
      return overrideModelId === this.config.MLX_VLM_MODEL
        ? this.vlmModel(overrideModelId)
        : this.localModel(overrideModelId);
    }

    const effectiveTier = this.normalizeTier(tier, mode);
    if (effectiveTier === "cloud-fast" && this.cloudProvider && this.cloudSource) {
      return {
        provider: this.cloudSource,
        modelId: this.cloudModelId,
        isLocal: false,
        model: this.cloudProvider(this.cloudModelId),
      };
    }

    // Both chat and code default to MLX_DEFAULT_MODEL; MLX_FAST_MODEL is only
    // a lighter-weight option in the picker.
    return this.localModel(this.config.MLX_DEFAULT_MODEL);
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
   * Resolves a model served by the local vision-language channel
   * (`mlx_vlm.server`, :8083). Two callers:
   * - `resolve()` when the user explicitly selects `MLX_VLM_MODEL` (the
   *   FLUX 3 Klein PUP) in the picker.
   * - local text-model turns that carry image/audio attachments: pure-text
   *   turns stay on `mlx_lm.server`, multimodal turns are rerouted here.
   */
  private vlmModel(modelId: string): ResolvedModel {
    return {
      provider: "mlx-vlm",
      modelId,
      isLocal: true,
      model: this.mlxVlmProvider(modelId),
    };
  }

  /**
   * Resolves the local vision-language model (`MLX_VLM_MODEL` via
   * `mlx_vlm.server`, :8083) for local turns that carry image/audio
   * attachments. `mlx_lm.server` cannot accept those parts, so multimodal
   * local turns are routed to the VLM channel instead of degrading to text
   * placeholders. Falls back to the text model when VLM is unavailable.
   */
  resolveVision(): ResolvedModel {
    return this.vlmModel(this.config.MLX_VLM_MODEL);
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
    return this.probeHealth(`${this.config.MLX_BASE_URL.replace(/\/+$/, "")}/models`);
  }

  /**
   * Checks whether the local vision channel `mlx_vlm.server` (:8083) is reachable.
   */
  async checkLocalVLMHealth(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    return this.probeHealth(`${this.config.MLX_VLM_BASE_URL.replace(/\/+$/, "")}/models`);
  }

  private async probeHealth(url: string): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    try {
      const res = await fetch(url, {
        signal: controller.signal,
      });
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
    } finally {
      clearTimeout(timer);
    }
  }
}
