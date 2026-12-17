import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV2 } from "@ai-sdk/provider";
import type { InteractionMode, Message, ModelTier } from "@matrix-agent/shared-types";
import type { CoreConfig } from "../config.ts";
import { createMlxGuardedLanguageModel } from "./mlx-guarded-model.ts";
import { type MLXEnqueueOptions, MLXSerialQueue, type QueuePriority } from "./mlx-queue.ts";
import {
  extractModelMetadata,
  type ModelCapabilityProfile,
  type ModelProfileOverrides,
  resolveModelProfile as buildModelProfile,
} from "./model-profile.ts";

const execFileAsync = promisify(execFile);

/**
 * Best-effort process snapshot of the local MLX Swift text server started by
 * `infra/scripts/restart-mlx.sh` (which writes `mlx-lm.pid` into the shared
 * log dir). Returns null when the pid file or process is absent — callers
 * must treat every field as optional telemetry, never a health signal.
 */
async function readMlxLmProcessInfo(): Promise<{
  model: string;
  memoryMb: number;
} | null> {
  let pid: string;
  try {
    pid = (
      await readFile(join(homedir(), "Library", "Logs", "matrix-agent", "mlx-lm.pid"), "utf8")
    ).trim();
    if (!/^\d+$/.test(pid)) return null;
  } catch {
    return null;
  }
  try {
    // `rss=` is reported in KB on macOS. Combined output keeps it to one probe.
    const { stdout } = await execFileAsync("ps", ["-o", "rss=", "-o", "command=", "-p", pid], {
      timeout: 5_000,
    });
    // Output is a single line: "<rss_kb> <full command>". `rss` is in KB on macOS.
    const rssMatch = stdout.match(/^\s*(\d+)\b/);
    const commandMatch = stdout.match(/--model\s+(\S+)/);
    if (!rssMatch) return null;
    return {
      memoryMb: Math.round(Number(rssMatch[1]) / 1024),
      model: commandMatch?.[1] ?? "",
    };
  } catch {
    return null;
  }
}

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
  /** Hardware scheduling tier applied when this model runs on local MLX. */
  priority?: QueuePriority;
  /** Conservative capability profile used for context budgeting/tool loading. */
  profile?: ModelCapabilityProfile;
}

export interface ResolveModelOptions {
  /** Explicit six-tier MLX priority override (e.g. background evals/memory). */
  priority?: QueuePriority;
}

export type LocalModelLoader = (
  model: Pick<ResolvedModel, "provider" | "modelId">,
  signal?: AbortSignal,
) => Promise<void>;

/**
 * `fetch` wrapper for the MLX Swift text server (:8080): injects
 * `repetition_penalty` / `repetition_context_size` into every chat
 * completion body unless the caller supplied its own values. The server's
 * default penalty is 0 (off), which lets local gemma models degenerate into
 * unbounded repetition loops; a mild penalty suppresses them at the source.
 * Non-JSON or non-chat requests pass through untouched.
 */
export function injectMlxSampling(config: CoreConfig): typeof fetch {
  const baseFetch: typeof fetch = fetch;
  const wrapped = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (
        init?.method !== "POST" ||
        !url.includes("/chat/completions") ||
        typeof init.body !== "string"
      ) {
        return baseFetch(input, init);
      }
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        const patched: Record<string, unknown> = {
          ...body,
          ...(body.repetition_penalty === undefined
            ? { repetition_penalty: config.MLX_REPETITION_PENALTY }
            : {}),
          ...(body.repetition_context_size === undefined
            ? { repetition_context_size: config.MLX_REPETITION_CONTEXT_SIZE }
            : {}),
        };
        return baseFetch(input, { ...init, body: JSON.stringify(patched) });
      } catch {
        return baseFetch(input, init);
      }
    },
    { preconnect: () => {} },
  );
  return wrapped as typeof fetch;
}

function parseModelProfileOverrides(
  raw: string | undefined,
): Record<string, ModelProfileOverrides> {
  if (!raw?.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ModelProfileOverrides> = {};
    for (const [modelPattern, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const source = value as Record<string, unknown>;
      const override: ModelProfileOverrides = {};
      for (const key of ["contextWindow", "maxOutputTokens", "maxTools"] as const) {
        const num = source[key];
        if (typeof num === "number" && Number.isFinite(num) && num > 0) {
          override[key] = Math.trunc(num);
        }
      }
      if (
        typeof source.contextSafetyRatio === "number" &&
        Number.isFinite(source.contextSafetyRatio) &&
        source.contextSafetyRatio > 0
      ) {
        override.contextSafetyRatio = source.contextSafetyRatio;
      }
      for (const key of [
        "supportsTools",
        "supportsVision",
        "supportsAudio",
        "supportsReasoning",
        "supportsStructuredOutput",
        "supportsTemperature",
      ] as const) {
        if (typeof source[key] === "boolean") override[key] = source[key];
      }
      if (
        source.toolCallFormat === "native" ||
        source.toolCallFormat === "prompted" ||
        source.toolCallFormat === "none"
      ) {
        override.toolCallFormat = source.toolCallFormat;
      }
      if (Object.keys(override).length > 0) out[modelPattern] = override;
    }
    return out;
  } catch (err) {
    console.warn(
      `[ModelRouter] Ignoring invalid MODEL_PROFILE_OVERRIDES_JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return {};
  }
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
  private localModelLoader?: LocalModelLoader;
  private readonly profileCache = new Map<
    string,
    { expiresAt: number; profile: ModelCapabilityProfile }
  >();
  private readonly profileOverrides: Record<string, ModelProfileOverrides>;

  constructor(
    config: CoreConfig,
    mlxQueue = new MLXSerialQueue({
      backgroundEvalsMinIntervalMs: config.MLX_BACKGROUND_EVAL_MIN_INTERVAL_MS,
    }),
  ) {
    this.config = config;
    this.mlxQueue = mlxQueue;
    this.profileOverrides = parseModelProfileOverrides(config.MODEL_PROFILE_OVERRIDES_JSON);

    this.mlxProvider = createOpenAICompatible({
      name: "mlx-lm",
      baseURL: config.MLX_BASE_URL,
      apiKey: "mlx-local",
      ...(config.MLX_REPETITION_PENALTY > 0 ? { fetch: injectMlxSampling(config) } : {}),
    });

    // Vision channel: the text server is text-only, so local image inputs go
    // through the Swift VLM server's OpenAI-compatible endpoint instead.
    this.mlxVlmProvider = createOpenAICompatible({
      name: "mlx-vlm",
      baseURL: config.MLX_VLM_BASE_URL,
      apiKey: "mlx-local",
    });

    // Cloud routing: DeepSeek direct API only (OpenAI-compatible).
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

  /**
   * Registers the process manager that ensures the requested single-model MLX
   * server is resident. Invoked inside the hardware queue right before each
   * actual local inference call, so weight swaps are serialized with inference.
   */
  setLocalModelLoader(loader: LocalModelLoader): void {
    this.localModelLoader = loader;
  }

  private priorityForMode(mode: InteractionMode): QueuePriority {
    return mode === "code" ? "interactive-code" : "interactive-chat";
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
   * FLUX image / prompt-upsampler models are internal image-mode backends
   * (`MLX_VLM_MODEL`, `MLX_IMAGE_MODEL`), not selectable chat models.
   */
  private isSelectableLocalModel(modelId: string): boolean {
    return !/flux/i.test(modelId);
  }

  /**
   * Lists configured local MLX models (primary + fast), excluding FLUX
   * image-mode backends so clients never offer them as chat models.
   */
  listLocalModels(): Array<{ id: string; role: "primary" | "fast" }> {
    const models = this.config.MLX_MODELS.filter((id) => this.isSelectableLocalModel(id));
    return models.map((id) => ({
      id,
      role: id === this.config.MLX_FAST_MODEL ? "fast" : "primary",
    }));
  }

  /**
   * Lists explicitly selectable models across local MLX and the direct DeepSeek API.
   *
   * All selectable configured MLX models are exposed (not just the mode's
   * default) so the UI can offer 12B / 26B / E4B in the same picker; `default`
   * marks the one the mode boots with when the user has not chosen explicitly
   * (both chat and code boot with MLX_DEFAULT_MODEL). FLUX image models are
   * filtered out because image mode resolves its VLM backend separately.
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
      ...this.config.MLX_MODELS.filter((id) => this.isSelectableLocalModel(id)).map((modelId) => ({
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

  /** Resolves a contract model tier into the concrete `"local"` or `"cloud-fast"` route. */
  normalizeTier(tier: ModelTier, _mode?: InteractionMode): "local" | "cloud-fast" {
    if (tier === "local") {
      return "local";
    }
    if (tier === "cloud-fast") {
      return this.cloudProvider ? "cloud-fast" : "local";
    }
    throw new Error(`Unsupported model tier: ${String(tier)}`);
  }

  /**
   * Resolves a Vercel AI SDK LanguageModelV2 for the requested tier and interaction mode.
   * When `overrideModelId` matches a configured MLX model, routes directly to it under the MLX serial queue.
   * A model that also backs the VLM channel (`MLX_VLM_MODEL`, e.g. the FLUX 3
   * Klein PUP) is served by the MLX Swift VLM server, not the text-only server.
   * Cloud turns always use the configured default DeepSeek model
   * (`DEEPSEEK_MODEL`); per-message cloud model selection has been removed.
   */
  resolve(
    tier: ModelTier,
    mode: InteractionMode,
    overrideModelId?: string,
    options?: ResolveModelOptions,
  ): ResolvedModel {
    const priority = options?.priority ?? this.priorityForMode(mode);
    if (
      overrideModelId &&
      (this.config.MLX_MODELS.includes(overrideModelId) ||
        overrideModelId === this.config.MLX_VLM_MODEL)
    ) {
      return overrideModelId === this.config.MLX_VLM_MODEL
        ? this.vlmModel(overrideModelId, priority)
        : this.localModel(overrideModelId, priority);
    }

    const effectiveTier = this.normalizeTier(tier);
    if (effectiveTier === "cloud-fast" && this.cloudProvider && this.cloudSource) {
      return {
        provider: this.cloudSource,
        modelId: this.cloudModelId,
        isLocal: false,
        model: this.cloudProvider(this.cloudModelId),
        profile: this.cachedOrBuiltinProfile(this.cloudSource, this.cloudModelId),
      };
    }

    // Both chat and code default to MLX_DEFAULT_MODEL; MLX_FAST_MODEL is only
    // a lighter-weight option in the picker.
    return this.localModel(this.config.MLX_DEFAULT_MODEL, priority);
  }

  private localModel(
    modelId = this.config.MLX_DEFAULT_MODEL,
    priority: QueuePriority = "interactive-chat",
  ): ResolvedModel {
    return {
      provider: "mlx",
      modelId,
      isLocal: true,
      priority,
      profile: this.cachedOrBuiltinProfile("mlx", modelId),
      model: createMlxGuardedLanguageModel({
        queue: this.mlxQueue,
        model: this.mlxProvider(modelId),
        label: `mlx:${modelId}`,
        priority,
        workload: "llm",
        prepare: async (signal) => {
          await this.localModelLoader?.({ provider: "mlx", modelId }, signal);
        },
      }),
    };
  }

  /**
   * Resolves a model served by the local vision-language channel
   * (MLX Swift VLM server, :8083). Callers:
   * - Image mode and local text-model turns that carry image/audio
   *   attachments (`resolveVision()`); pure-text turns stay on the text server.
   * - `resolve()` when a client explicitly passes `MLX_VLM_MODEL` (the
   *   FLUX 3 Klein PUP), even though it is hidden from the model picker.
   */
  private vlmModel(modelId: string, priority: QueuePriority = "interactive-chat"): ResolvedModel {
    return {
      provider: "mlx-vlm",
      modelId,
      isLocal: true,
      priority,
      profile: this.cachedOrBuiltinProfile("mlx-vlm", modelId),
      model: createMlxGuardedLanguageModel({
        queue: this.mlxQueue,
        model: this.mlxVlmProvider(modelId),
        label: `mlx-vlm:${modelId}`,
        priority,
        workload: "vlm",
        prepare: async (signal) => {
          await this.localModelLoader?.({ provider: "mlx-vlm", modelId }, signal);
        },
      }),
    };
  }

  /**
   * Resolves the local vision-language model (`MLX_VLM_MODEL` via
   * MLX Swift VLM server, :8083) for local turns that carry image/audio
   * attachments. The text server cannot accept those parts, so multimodal
   * local turns are routed to the VLM channel instead of degrading to text
   * placeholders. Falls back to the text model when VLM is unavailable.
   */
  resolveVision(priority: QueuePriority = "interactive-chat"): ResolvedModel {
    return this.vlmModel(this.config.MLX_VLM_MODEL, priority);
  }

  private overridesFor(modelId: string): ModelProfileOverrides | undefined {
    if (Object.keys(this.profileOverrides).length === 0) return undefined;
    if (this.profileOverrides[modelId]) return this.profileOverrides[modelId];
    const normalized = modelId.toLowerCase();
    for (const [pattern, override] of Object.entries(this.profileOverrides)) {
      if (pattern !== "*" && normalized.includes(pattern.toLowerCase())) return override;
    }
    return this.profileOverrides["*"];
  }

  private buildProfileInput(
    provider: ResolvedModel["provider"],
    modelId: string,
  ): {
    modelId: string;
    provider: ResolvedModel["provider"];
    overrides?: ModelProfileOverrides;
    fallbackContextWindow: number;
    fallbackMaxOutputTokens: number;
  } {
    return provider === "deepseek"
      ? {
          modelId,
          provider,
          overrides: this.overridesFor(modelId),
          fallbackContextWindow: this.config.DEEPSEEK_CONTEXT_WINDOW,
          fallbackMaxOutputTokens: this.config.DEEPSEEK_MAX_OUTPUT_TOKENS,
        }
      : {
          modelId,
          provider,
          overrides: this.overridesFor(modelId),
          fallbackContextWindow: this.config.MLX_CONTEXT_WINDOW,
          fallbackMaxOutputTokens: this.config.MLX_MAX_TOKENS,
        };
  }

  private cachedOrBuiltinProfile(
    provider: ResolvedModel["provider"],
    modelId: string,
  ): ModelCapabilityProfile {
    const cached = this.profileCache.get(`${provider}:${modelId}`);
    if (cached && cached.expiresAt > Date.now()) return cached.profile;
    return buildModelProfile(this.buildProfileInput(provider, modelId));
  }

  /** Returns the cached/profile-fallback capability profile without network I/O. */
  getConfiguredModelProfile(
    provider: ResolvedModel["provider"],
    modelId: string,
  ): ModelCapabilityProfile {
    return this.cachedOrBuiltinProfile(provider, modelId);
  }

  /**
   * Resolves a capability profile from `/models` metadata when reachable,
   * falling back to built-in/configured limits. Cached for 5 minutes so the
   * per-turn budget calculation never adds repeated network latency.
   */
  async getModelProfile(
    provider: ResolvedModel["provider"],
    modelId: string,
    options?: { refresh?: boolean },
  ): Promise<ModelCapabilityProfile> {
    const cacheKey = `${provider}:${modelId}`;
    const cached = this.profileCache.get(cacheKey);
    if (!options?.refresh && cached && cached.expiresAt > Date.now()) {
      return cached.profile;
    }

    const baseUrl =
      provider === "deepseek"
        ? this.cloudBaseUrl
        : provider === "mlx-vlm"
          ? this.config.MLX_VLM_BASE_URL
          : this.config.MLX_BASE_URL;
    const apiKey =
      provider === "deepseek" ? this.cloudApiKey : provider === "mlx-vlm" ? "mlx-local" : "mlx-local";

    let metadata = null;
    try {
      const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) {
        metadata = extractModelMetadata(await response.json(), modelId);
      }
    } catch {
      // Offline/unavailable model server: use conservative profile fallback.
    }

    const profile = buildModelProfile({
      ...this.buildProfileInput(provider, modelId),
      metadata,
    });
    this.profileCache.set(cacheKey, { expiresAt: Date.now() + 5 * 60_000, profile });
    return profile;
  }

  /**
   * Wraps execution through `MLXSerialQueue` when targeting the local MLX Swift
   * text/VLM servers, while allowing cloud API calls to run concurrently
   * without blocking local Apple Silicon unified memory.
   */
  async executeWithGuard<T>(
    resolved: ResolvedModel,
    label: string,
    fn: () => Promise<T>,
    options?: {
      priority?: QueuePriority;
      queueTimeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    if (!resolved.isLocal) {
      return fn();
    }
    const enqueueOpts: MLXEnqueueOptions = {
      priority: options?.priority ?? resolved.priority ?? "interactive-chat",
      workload: resolved.provider === "mlx-vlm" ? "vlm" : "llm",
      queueTimeoutMs: options?.queueTimeoutMs,
      signal: options?.signal,
    };
    return this.mlxQueue.enqueue(label, fn, enqueueOpts);
  }

  /**
   * Checks whether the local MLX Swift text server (:8080) is reachable, and when the
   * process can be identified via the shared pid file, also reports the model
   * it was booted with and its resident memory footprint (RSS, MB). The
   * process-level fields are best-effort: their absence never flips `ok`.
   */
  async checkLocalMLXHealth(): Promise<{
    ok: boolean;
    latencyMs: number;
    error?: string;
    model?: string;
    memoryMb?: number;
  }> {
    const [probe, processInfo] = await Promise.all([
      this.probeHealth(`${this.config.MLX_BASE_URL.replace(/\/+$/, "")}/models`),
      readMlxLmProcessInfo(),
    ]);
    return {
      ...probe,
      ...(processInfo && processInfo.model
        ? { model: processInfo.model, memoryMb: processInfo.memoryMb }
        : processInfo
          ? { memoryMb: processInfo.memoryMb }
          : {}),
    };
  }

  /**
   * Checks whether the local MLX Swift VLM server (:8083) is reachable.
   */
  async checkLocalVLMHealth(): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
    return this.probeHealth(`${this.config.MLX_VLM_BASE_URL.replace(/\/+$/, "")}/models`);
  }

  private async probeHealth(
    url: string,
  ): Promise<{ ok: boolean; latencyMs: number; error?: string }> {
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
