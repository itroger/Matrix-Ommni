/**
 * Local model capability profiles (Phase 5).
 *
 * Mastra/AI SDK expose model capabilities through provider metadata, but local
 * MLX Swift servers may be offline, still loading, or report only a subset of
 * `/v1/models` fields. Matrix therefore keeps a small, explicit compatibility
 * profile layer whose only job is to describe conservative per-model limits and
 * tool/context behavior for prompt budgeting and dynamic tool loading.
 *
 * Re-audit when Mastra adds first-class model capability/budget resolution.
 */

export interface ProviderModelMetadata {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsTools?: boolean;
  supportsTemperature?: boolean;
  supportsVision?: boolean;
  supportsAudio?: boolean;
  supportsReasoning?: boolean;
  supportsStructuredOutput?: boolean;
  toolCallFormat?: ModelToolCallFormat;
}

export type ModelToolCallFormat = "native" | "prompted" | "none";
export type ModelProfileSource = "builtin" | "provider" | "override" | "fallback";

export interface ModelCapabilityProfile {
  id: string;
  provider: "mlx" | "mlx-vlm" | "deepseek";
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsAudio: boolean;
  supportsReasoning: boolean;
  supportsStructuredOutput: boolean;
  supportsTemperature: boolean;
  toolCallFormat: ModelToolCallFormat;
  /** Conservative maximum number of tools exposed to the model in one step. */
  maxTools: number;
  /** Fraction of the context window usable before output/overhead reserves. */
  contextSafetyRatio: number;
  source: ModelProfileSource;
}

export interface ModelProfileOverrides {
  contextWindow?: number;
  maxOutputTokens?: number;
  supportsTools?: boolean;
  supportsVision?: boolean;
  supportsAudio?: boolean;
  supportsReasoning?: boolean;
  supportsStructuredOutput?: boolean;
  supportsTemperature?: boolean;
  toolCallFormat?: ModelToolCallFormat;
  maxTools?: number;
  contextSafetyRatio?: number;
}

type BuiltinProfile = Omit<
  ModelCapabilityProfile,
  "id" | "provider" | "source" | "supportsTemperature"
> & { match: string[] };

const BUILTIN_PROFILES: BuiltinProfile[] = [
  {
    match: ["flux-3-image-klein-pup"],
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
    supportsTools: false,
    supportsVision: true,
    supportsAudio: true,
    supportsReasoning: true,
    supportsStructuredOutput: false,
    toolCallFormat: "none",
    maxTools: 0,
    contextSafetyRatio: 0.8,
  },
  {
    match: ["gemma-4-e4b"],
    contextWindow: 32_768,
    maxOutputTokens: 4_096,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsReasoning: true,
    supportsStructuredOutput: true,
    toolCallFormat: "native",
    maxTools: 8,
    contextSafetyRatio: 0.75,
  },
  {
    match: ["gemma-4-26b-a4b", "gemma-4-12b"],
    contextWindow: 32_768,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsReasoning: true,
    supportsStructuredOutput: true,
    toolCallFormat: "native",
    maxTools: 12,
    contextSafetyRatio: 0.8,
  },
  {
    match: ["deepseek"],
    contextWindow: 1_048_576,
    maxOutputTokens: 393_216,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsReasoning: true,
    supportsStructuredOutput: true,
    toolCallFormat: "native",
    maxTools: 24,
    contextSafetyRatio: 0.75,
  },
];

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function toPositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  return typeof parsed === "number" && Number.isFinite(parsed) && parsed > 0
    ? Math.trunc(parsed)
    : undefined;
}

function toStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return values.length > 0 ? values : undefined;
}

/** Finds `modelId` in an OpenAI-compatible `/models` payload. */
export function extractModelMetadata(
  payload: unknown,
  modelId: string,
): ProviderModelMetadata | null {
  const root = asRecord(payload);
  const data = root?.data;
  if (!Array.isArray(data)) return null;

  const entry = data
    .map((item) => asRecord(item))
    .find((item): item is Record<string, unknown> => item?.id === modelId);
  if (!entry) return null;

  const capabilities = asRecord(entry.capabilities);
  const architecture = asRecord(entry.architecture);
  const extraCapabilities = asRecord(entry.model_capabilities);

  const inputModalities =
    toStringArray(entry.input_modalities) ??
    toStringArray(architecture?.input_modalities) ??
    toStringArray(entry.input_modalities);
  const outputModalities =
    toStringArray(entry.output_modalities) ?? toStringArray(architecture?.output_modalities);

  const visionCapability = capabilities?.vision ?? capabilities?.image ?? extraCapabilities?.vision;
  const audioCapability = capabilities?.audio ?? extraCapabilities?.audio;
  const reasoningCapability = capabilities?.reasoning ?? extraCapabilities?.reasoning;
  const structuredCapability =
    capabilities?.structured_output ??
    capabilities?.structuredOutput ??
    extraCapabilities?.structured_output;

  const rawToolFormat =
    capabilities?.tool_call_format ?? entry.tool_call_format ?? extraCapabilities?.tool_call_format;
  const toolCallFormat: ModelToolCallFormat | undefined =
    rawToolFormat === "native" || rawToolFormat === "prompted" || rawToolFormat === "none"
      ? rawToolFormat
      : undefined;

  const contextWindow = toPositiveInt(entry.context_window);
  const maxOutputTokens = toPositiveInt(entry.max_output_tokens);
  return {
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(typeof capabilities?.tools === "boolean" ? { supportsTools: capabilities.tools } : {}),
    ...(typeof capabilities?.temperature === "boolean"
      ? { supportsTemperature: capabilities.temperature }
      : {}),
    ...(typeof visionCapability === "boolean" ? { supportsVision: visionCapability } : {}),
    ...(typeof audioCapability === "boolean" ? { supportsAudio: audioCapability } : {}),
    ...(typeof reasoningCapability === "boolean" ? { supportsReasoning: reasoningCapability } : {}),
    ...(typeof structuredCapability === "boolean"
      ? { supportsStructuredOutput: structuredCapability }
      : {}),
    ...(toolCallFormat ? { toolCallFormat } : {}),
  };
}

function findBuiltin(modelId: string): BuiltinProfile | undefined {
  const normalized = modelId.toLowerCase();
  return BUILTIN_PROFILES.find((entry) =>
    entry.match.some((pattern) => normalized.includes(pattern)),
  );
}

function clampPositive(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : fallback;
}

function clampRatio(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? Math.min(0.95, Math.max(0.45, value)) : fallback;
}

/**
 * Resolves a conservative capability profile from built-in knowledge, optional
 * provider `/models` metadata, and caller overrides. Provider values win over
 * built-ins; built-ins win over configured fallback limits.
 */
export function resolveModelProfile(input: {
  modelId: string;
  provider: ModelCapabilityProfile["provider"];
  metadata?: ProviderModelMetadata | null;
  overrides?: ModelProfileOverrides;
  fallbackContextWindow?: number;
  fallbackMaxOutputTokens?: number;
}): ModelCapabilityProfile {
  const { modelId, provider, metadata, overrides } = input;
  const builtin = findBuiltin(modelId);
  const isLocal = provider !== "deepseek";
  const fallbackContext = clampPositive(
    input.fallbackContextWindow ?? 0,
    isLocal ? 32_768 : 1_048_576,
  );
  const fallbackOutput = clampPositive(
    input.fallbackMaxOutputTokens ?? 0,
    isLocal ? 8_192 : 393_216,
  );

  const baseContext = overrides?.contextWindow ?? builtin?.contextWindow ?? fallbackContext;
  const baseOutput = overrides?.maxOutputTokens ?? builtin?.maxOutputTokens ?? fallbackOutput;

  const inputModalities = metadata?.inputModalities;
  const providerContext = metadata?.contextWindow;
  const providerOutput = metadata?.maxOutputTokens;
  const hasOverrides = Boolean(overrides && Object.keys(overrides).length > 0);
  const hasProviderData = Boolean(
    providerContext ||
      providerOutput ||
      inputModalities ||
      metadata?.supportsTools !== undefined ||
      metadata?.supportsVision !== undefined ||
      metadata?.supportsAudio !== undefined ||
      metadata?.supportsReasoning !== undefined ||
      metadata?.supportsStructuredOutput !== undefined ||
      metadata?.toolCallFormat !== undefined,
  );

  const contextWindow = clampPositive(providerContext ?? baseContext, fallbackContext);
  const maxOutputTokens = Math.min(
    contextWindow,
    clampPositive(providerOutput ?? baseOutput, fallbackOutput),
  );

  const supportsVision =
    overrides?.supportsVision ??
    metadata?.supportsVision ??
    (inputModalities ? inputModalities.includes("image") : builtin?.supportsVision) ??
    false;
  const supportsAudio =
    overrides?.supportsAudio ??
    metadata?.supportsAudio ??
    (inputModalities ? inputModalities.includes("audio") : builtin?.supportsAudio) ??
    false;
  const supportsTools =
    overrides?.supportsTools ?? metadata?.supportsTools ?? builtin?.supportsTools ?? true;

  const toolCallFormat: ModelToolCallFormat =
    overrides?.toolCallFormat ??
    metadata?.toolCallFormat ??
    (supportsTools ? (builtin?.toolCallFormat ?? "native") : "none");

  const maxTools = Math.max(
    0,
    Math.trunc(
      overrides?.maxTools ?? builtin?.maxTools ?? (supportsTools ? (isLocal ? 10 : 24) : 0),
    ),
  );

  return {
    id: modelId,
    provider,
    contextWindow,
    maxOutputTokens,
    supportsTools,
    supportsVision,
    supportsAudio,
    supportsReasoning:
      overrides?.supportsReasoning ??
      metadata?.supportsReasoning ??
      builtin?.supportsReasoning ??
      false,
    supportsStructuredOutput:
      overrides?.supportsStructuredOutput ??
      metadata?.supportsStructuredOutput ??
      builtin?.supportsStructuredOutput ??
      supportsTools,
    supportsTemperature: overrides?.supportsTemperature ?? metadata?.supportsTemperature ?? true,
    toolCallFormat,
    maxTools: supportsTools ? maxTools : 0,
    contextSafetyRatio: clampRatio(
      overrides?.contextSafetyRatio ?? builtin?.contextSafetyRatio ?? 0.75,
      0.75,
    ),
    source: hasProviderData
      ? "provider"
      : hasOverrides
        ? "override"
        : builtin
          ? "builtin"
          : "fallback",
  };
}

export function summarizeModelProfile(profile: ModelCapabilityProfile): string {
  const modalities = ["text"];
  if (profile.supportsVision) modalities.push("image");
  if (profile.supportsAudio) modalities.push("audio");
  return [
    `${profile.id} (${profile.provider})`,
    `context=${profile.contextWindow}`,
    `maxOutput=${profile.maxOutputTokens}`,
    `tools=${profile.supportsTools ? profile.toolCallFormat : "none"}`,
    `maxTools=${profile.maxTools}`,
    `input=${modalities.join("+")}`,
    `reasoning=${profile.supportsReasoning}`,
    `structured=${profile.supportsStructuredOutput}`,
    `temperature=${profile.supportsTemperature}`,
    `source=${profile.source}`,
  ].join(" ");
}
