/**
 * Minimal model metadata extracted from the canonical OpenAI-compatible
 * `/models` fields (`context_window`, `max_output_tokens`, modality arrays and
 * `capabilities`). Unknown field aliases are intentionally ignored.
 */
export interface ProviderModelMetadata {
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  outputModalities?: string[];
  supportsTools?: boolean;
  supportsTemperature?: boolean;
}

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
  const values = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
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

  const inputModalities = toStringArray(entry.input_modalities);
  const outputModalities = toStringArray(entry.output_modalities);

  return {
    contextWindow: toPositiveInt(entry.context_window),
    maxOutputTokens: toPositiveInt(entry.max_output_tokens),
    ...(inputModalities ? { inputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(typeof capabilities?.tools === "boolean"
      ? { supportsTools: capabilities.tools }
      : {}),
    ...(typeof capabilities?.temperature === "boolean"
      ? { supportsTemperature: capabilities.temperature }
      : {}),
  };
}

/**
 * Converts provider metadata into the shape OpenCode expects when registering a
 * provider model. Unknown capabilities default to the previous matrix behavior
 * (tools + temperature enabled, text input/output).
 */
export function toOpencodeCapabilities(
  metadata: ProviderModelMetadata | null,
): Record<string, unknown> {
  return {
    tools: metadata?.supportsTools ?? true,
    temperature: metadata?.supportsTemperature ?? true,
    input: metadata?.inputModalities?.length ? metadata.inputModalities : ["text"],
    output: metadata?.outputModalities?.length ? metadata.outputModalities : ["text"],
  };
}
