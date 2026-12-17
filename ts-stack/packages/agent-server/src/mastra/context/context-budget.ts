import type { ModelCapabilityProfile } from "@matrix-agent/core-infra";

/**
 * Dynamic context budget (Phase 5).
 *
 * Static local/cloud token limits either waste large cloud windows or overflow
 * smaller local models once tool schemas and output reserves are counted. This
 * pure calculator derives the prompt token limit from the active model
 * capability profile, the turn's instruction/tool prompt overhead, and the
 * reserved output budget. The resulting limit is passed to the native Mastra
 * `MatrixTokenLimiter` processor instead of hard-coded defaults.
 */
export interface ContextBudget {
  profileId: string;
  provider: ModelCapabilityProfile["provider"];
  contextWindow: number;
  safetyRatio: number;
  reservedOutputTokens: number;
  instructionTokens: number;
  toolSchemaTokens: number;
  memoryReserveTokens: number;
  promptTokenLimit: number;
  source: ModelCapabilityProfile["source"];
}

export interface ToolPromptShape {
  name: string;
  description?: string;
}

/** Cheap deterministic token estimate: ~4 ASCII chars/token, ~1.5 CJK chars/token. */
export function estimateTextTokens(text: string | undefined): number {
  if (!text) return 0;
  let cjk = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3040 && code <= 0x30ff)
    ) {
      cjk += 1;
    }
  }
  const other = Math.max(0, text.length - cjk);
  return Math.ceil(cjk / 1.5 + other / 4);
}

export function estimateToolSchemaTokens(tools: Record<string, ToolPromptShape>): number {
  let total = 0;
  for (const [key, tool] of Object.entries(tools)) {
    // ~110 tokens covers the JSON schema envelope for a typical tool; the
    // description and name are measured from their actual strings.
    total += 110 + estimateTextTokens(tool.description) + estimateTextTokens(tool.name || key);
  }
  return total;
}

/**
 * Caps the prompt budget spent on tool JSON schemas (default ~22% of the
 * usable context window, at least 900 tokens) so dynamic tool loading cannot
 * crowd out conversation history on small local models.
 */
export function toolSchemaTokenBudget(profile: ModelCapabilityProfile): number {
  const usableWindow = Math.floor(profile.contextWindow * profile.contextSafetyRatio);
  return Math.max(900, Math.floor(usableWindow * 0.22));
}

export function resolveMaxOutputTokens(
  profile: ModelCapabilityProfile,
  configuredMaxTokens: number,
): number {
  const configured = Number.isFinite(configuredMaxTokens)
    ? Math.max(256, Math.trunc(configuredMaxTokens))
    : profile.maxOutputTokens;
  return Math.max(256, Math.min(profile.maxOutputTokens, configured));
}

export function computeContextBudget(args: {
  profile: ModelCapabilityProfile;
  instructions?: string;
  tools?: Record<string, ToolPromptShape>;
  requestedMaxOutputTokens?: number;
  memoryReserveTokens?: number;
}): ContextBudget {
  const { profile } = args;
  const instructionTokens = estimateTextTokens(args.instructions);
  const toolSchemaTokens = estimateToolSchemaTokens(args.tools ?? {});
  const reservedOutputTokens = resolveMaxOutputTokens(
    profile,
    args.requestedMaxOutputTokens ?? profile.maxOutputTokens,
  );
  const memoryReserveTokens = Math.max(0, Math.trunc(args.memoryReserveTokens ?? 0));
  const usableWindow = Math.floor(profile.contextWindow * profile.contextSafetyRatio);
  const rawPromptLimit =
    usableWindow -
    reservedOutputTokens -
    instructionTokens -
    toolSchemaTokens -
    memoryReserveTokens;
  // Never collapse below a small floor: the token limiter still protects the
  // provider call, while extremely tiny models should remain able to answer.
  const promptTokenLimit = Math.max(1024, rawPromptLimit);
  return {
    profileId: profile.id,
    provider: profile.provider,
    contextWindow: profile.contextWindow,
    safetyRatio: profile.contextSafetyRatio,
    reservedOutputTokens,
    instructionTokens,
    toolSchemaTokens,
    memoryReserveTokens,
    promptTokenLimit,
    source: profile.source,
  };
}
