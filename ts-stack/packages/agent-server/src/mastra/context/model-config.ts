import {
  type CoreConfig,
  type ModelCapabilityProfile,
  type ModelRouter,
  type ResolvedModel,
  resolveModelProfile,
} from "@matrix-agent/core-infra";
import { resolveMaxOutputTokens } from "./context-budget.ts";

/**
 * Resolves the capability profile for a turn without issuing network requests.
 * The router cache warmed at startup is authoritative; the built-in fallback
 * keeps standalone/test routers working.
 */
export function resolveTurnCapabilityProfile(
  config: CoreConfig,
  modelRouter: Pick<ModelRouter, "getConfiguredModelProfile"> | ModelRouter,
  resolved: ResolvedModel,
): ModelCapabilityProfile {
  if (resolved.profile) return resolved.profile;
  if (typeof modelRouter.getConfiguredModelProfile === "function") {
    return modelRouter.getConfiguredModelProfile(resolved.provider, resolved.modelId);
  }
  return resolveModelProfile({
    modelId: resolved.modelId,
    provider: resolved.provider,
    fallbackContextWindow: resolved.isLocal
      ? config.MLX_CONTEXT_WINDOW
      : config.DEEPSEEK_CONTEXT_WINDOW,
    fallbackMaxOutputTokens: resolved.isLocal
      ? config.MLX_MAX_TOKENS
      : config.DEEPSEEK_MAX_OUTPUT_TOKENS,
  });
}

/** Cloud turns keep the larger floor; local MLX uses the configured cap. */
export function resolveTurnMaxOutputTokens(
  config: CoreConfig,
  resolved: ResolvedModel,
  profile?: ModelCapabilityProfile,
): number {
  const configured = resolved.isLocal
    ? config.MLX_MAX_TOKENS
    : Math.max(8192, config.MLX_MAX_TOKENS);
  return profile ? resolveMaxOutputTokens(profile, configured) : configured;
}

/** Native Mastra `modelSettings` derived from the active capability profile. */
export function resolveTurnModelSettings(
  config: CoreConfig,
  resolved: ResolvedModel,
  profile?: ModelCapabilityProfile,
): { maxOutputTokens: number; maxRetries: number } {
  return {
    maxOutputTokens: resolveTurnMaxOutputTokens(config, resolved, profile),
    maxRetries: resolved.isLocal ? 0 : 2,
  };
}
