/**
 * Cloud model catalog (OpenAI-compatible `/models`) with a focus on the
 * OpenCode Go Zen API, which exposes a full multi-vendor list (GLM, Claude,
 * GPT, Gemini, Grok, Qwen, ...). Extraction is tolerant so the DeepSeek
 * catalog (bare `id` entries) also parses.
 */
export interface CloudModelSummary {
  modelId: string;
  /** Human-friendly provider name from the catalog (e.g. "GLM-5.3"). */
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputModalities?: string[];
  supportsTools?: boolean;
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

/**
 * Fetches and filters the catalog to *chat* models. Entries that explicitly
 * declare a `type` (Zen does: chat / embedding / image / video / audio) are
 * filtered to `type === "chat"`; entries without a type field (DeepSeek) are
 * all kept. Returns null on any failure so callers fall back to defaults.
 */
export async function fetchCloudChatModelCatalog(
  baseUrl: string,
  apiKey: string,
  timeoutMs = 8_000,
): Promise<CloudModelSummary[] | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as unknown;
    const data = asRecord(payload)?.data;
    if (!Array.isArray(data)) return null;

    const models: CloudModelSummary[] = [];
    for (const item of data) {
      const entry = asRecord(item);
      const modelId = entry?.id;
      if (typeof modelId !== "string" || !modelId.trim()) continue;
      // Zen entries declare their kind; non-chat kinds (embeddings, image,
      // video, transcription) must not appear in the chat model picker.
      if (typeof entry?.type === "string" && entry.type !== "chat") continue;

      const limit = asRecord(entry?.limit);
      const modalities = asRecord(entry?.modalities);
      const capabilities = asRecord(entry?.capabilities);
      const inputModalities =
        toStringArray(modalities?.input) ?? toStringArray(entry?.input_modalities);
      const tools = capabilities?.tools;
      const name = typeof entry?.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;

      models.push({
        modelId: modelId.trim(),
        ...(name ? { name } : {}),
        contextWindow:
          toPositiveInt(limit?.context) ??
          toPositiveInt(entry?.context_window) ??
          toPositiveInt(entry?.context_length),
        maxOutputTokens: toPositiveInt(limit?.output) ?? toPositiveInt(entry?.max_output_tokens),
        ...(inputModalities ? { inputModalities } : {}),
        ...(typeof tools === "boolean" ? { supportsTools: tools } : {}),
      });
    }
    return models.length > 0 ? models : null;
  } catch {
    return null;
  }
}
