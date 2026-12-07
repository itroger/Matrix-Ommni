import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV1 } from "ai";
import type { InteractionMode, Message, ModelTier } from "@matrix-agent/shared-types";
import type { CoreConfig } from "../config.ts";
import { fetchCloudChatModelCatalog } from "./cloud-catalog.ts";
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
  provider: "mlx" | "opencode-zen" | "deepseek";
  modelId: string;
  isLocal: boolean;
  model: LanguageModelV1;
}

/** The active cloud source: OpenCode Go when configured, DeepSeek otherwise. */
export type CloudSource = "opencode-zen" | "deepseek";

/** A catalog chat model offered for explicit cloud selection. */
export interface CloudSelectableModel {
  modelId: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  supportsTools?: boolean;
  /** True for the `.env`-configured default model. */
  default: boolean;
  source: "OpenCode Go" | "DeepSeek";
  provider: CloudSource;
}

/** Catalog cache lifetime: the Zen list is large and rarely changes. */
const CLOUD_CATALOG_TTL_MS = 5 * 60_000;

export class ModelRouter {
  private readonly config: CoreConfig;
  public readonly mlxQueue: MLXSerialQueue;

  private readonly mlxProvider;
  private readonly cloudProvider;

  private readonly cloudSource: CloudSource | null;
  private readonly cloudModelId: string;
  private readonly cloudBaseUrl: string;
  private readonly cloudApiKey: string;

  /** Cached `/models` chat catalog (null = not fetched yet). */
  private cloudCatalog: CloudSelectableModel[] | null = null;
  private cloudCatalogIds: Set<string> | null = null;
  private cloudCatalogAt = 0;
  private cloudCatalogInFlight: Promise<void> | null = null;

  constructor(config: CoreConfig, mlxQueue = new MLXSerialQueue()) {
    this.config = config;
    this.mlxQueue = mlxQueue;

    this.mlxProvider = createOpenAICompatible({
      name: "mlx-lm",
      baseURL: config.MLX_BASE_URL,
      apiKey: "mlx-local",
      fetch: mlxCompatFetch,
    });

    // Cloud routing priority: OpenCode Go (opencode.ai Zen) first, then the
    // direct DeepSeek API. Both are OpenAI-compatible, so the standard AI SDK
    // provider reaches either. `mlxCompatFetch` is intentionally not applied
    // here: both endpoints already stream `reasoning_content`, and rewriting
    // `"reasoning":` could corrupt legitimate JSON in code/text deltas.
    const zenKey = config.OPENCODE_ZEN_API_KEY?.trim();
    const deepseekKey = config.DEEPSEEK_API_KEY?.trim();
    if (zenKey) {
      this.cloudSource = "opencode-zen";
      this.cloudModelId = config.OPENCODE_ZEN_MODEL;
      this.cloudBaseUrl = config.OPENCODE_ZEN_BASE_URL;
      this.cloudApiKey = zenKey;
      this.cloudProvider = createOpenAICompatible({
        name: "opencode-zen",
        baseURL: config.OPENCODE_ZEN_BASE_URL,
        apiKey: zenKey,
      });
    } else if (deepseekKey) {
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
   * Lists every chat model the active cloud provider's `/models` catalog
   * offers (OpenCode Go exposes the full multi-vendor Zen list). The
   * configured default is guaranteed first and marked `default: true`.
   * Falls back to just the default when the catalog is unreachable.
   * Cached in memory for 5 minutes; concurrent callers share one fetch.
   */
  async listCloudCatalogModels(): Promise<CloudSelectableModel[]> {
    if (!this.cloudProvider || !this.cloudSource) return [];

    if (
      this.cloudCatalog &&
      Date.now() - this.cloudCatalogAt < CLOUD_CATALOG_TTL_MS
    ) {
      return this.cloudCatalog;
    }
    if (!this.cloudCatalogInFlight) {
      this.cloudCatalogInFlight = (async () => {
        const fetched = await fetchCloudChatModelCatalog(
          this.cloudBaseUrl,
          this.cloudApiKey,
        );
        if (fetched) {
          const byId = new Map(fetched.map((m) => [m.modelId, m]));
          // The configured default stays first even if the catalog omits it.
          const source = this.cloudSource;
          if (!source) return;
          const ordered: CloudSelectableModel[] = [];
          const add = (modelId: string) => {
            const meta = byId.get(modelId);
            ordered.push({
              ...(meta ?? { modelId }),
              modelId,
              default: modelId === this.cloudModelId,
              source: source === "opencode-zen" ? "OpenCode Go" : "DeepSeek",
              provider: source,
            });
          };
          add(this.cloudModelId);
          for (const m of fetched) {
            if (m.modelId !== this.cloudModelId) add(m.modelId);
          }
          this.cloudCatalog = ordered;
          this.cloudCatalogIds = new Set(ordered.map((m) => m.modelId));
          this.cloudCatalogAt = Date.now();
        }
      })().finally(() => {
        this.cloudCatalogInFlight = null;
      });
    }
    await this.cloudCatalogInFlight;

    if (this.cloudCatalog) return this.cloudCatalog;
    // Catalog unreachable: offer only the configured default.
    return [
      {
        modelId: this.cloudModelId,
        default: true,
        source: this.cloudSource === "opencode-zen" ? "OpenCode Go" : "DeepSeek",
        provider: this.cloudSource,
      },
    ];
  }

  /**
   * Lists explicitly selectable models across local MLX and the direct DeepSeek API (no "auto" tier).
   *
   * All configured MLX models are exposed (not just the current mode's default) so
   * the UI can offer 26B vs E4B in the same picker; `default` marks the one the
   * mode boots with when the user has not chosen explicitly.
   */
  listSelectableModels(mode: InteractionMode): Array<{
    tier: "local" | "cloud-fast";
    provider: "mlx" | "opencode-zen" | "deepseek";
    source: "MLX" | "OpenCode Go" | "DeepSeek";
    modelId: string;
    configured: boolean;
    role?: "primary" | "fast";
    default?: boolean;
  }> {
    const defaultLocalModelId =
      mode === "code" ? this.config.MLX_DEFAULT_MODEL : this.config.MLX_FAST_MODEL;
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
        provider: this.cloudSource ?? "deepseek",
        source: this.cloudSource === "opencode-zen" ? ("OpenCode Go" as const) : ("DeepSeek" as const),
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
   * Resolves a Vercel AI SDK LanguageModelV1 for the requested tier and interaction mode.
   * When `overrideModelId` matches a configured MLX model, routes directly to it under the MLX serial queue.
   * `cloudOverrideModelId` selects a specific catalog model (OpenCode Go Zen
   * exposes the full multi-vendor list); unknown ids fall back to the
   * configured default.
   */
  resolve(
    tier: ModelTier,
    mode: InteractionMode,
    overrideModelId?: string,
    cloudOverrideModelId?: string,
  ): ResolvedModel {
    if (overrideModelId && this.config.MLX_MODELS.includes(overrideModelId)) {
      return this.localModel(overrideModelId);
    }

    const effectiveTier = this.normalizeTier(tier, mode);
    if (effectiveTier === "cloud-fast" && this.cloudProvider && this.cloudSource) {
      const modelId = this.resolveCloudModelId(cloudOverrideModelId);
      return {
        provider: this.cloudSource,
        modelId,
        isLocal: false,
        model: this.cloudProvider(modelId),
      };
    }

    const targetModel =
      mode === "chat" ? this.config.MLX_FAST_MODEL : this.config.MLX_DEFAULT_MODEL;
    return this.localModel(targetModel);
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
   * Validates a client-requested cloud model id against the catalog.
   * DeepSeek only serves the configured model; the Zen catalog is checked
   * against the cached id set (unknown ids fall back to the default so a
   * stale client cannot 404 the turn). Before the first catalog fetch the
   * id is trusted as-is.
   */
  private resolveCloudModelId(cloudOverrideModelId?: string): string {
    const requested = cloudOverrideModelId?.trim();
    if (!requested) return this.cloudModelId;
    if (this.cloudSource === "deepseek") {
      return requested === this.config.DEEPSEEK_MODEL ? requested : this.cloudModelId;
    }
    if (this.cloudCatalogIds && !this.cloudCatalogIds.has(requested)) {
      return this.cloudModelId;
    }
    return requested;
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
