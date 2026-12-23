import {
  type CoreConfig,
  type ModelCapabilityProfile,
  type ModelRouter,
  type ResolvedModel,
  resolveModelProfile,
} from "@matrix-agent/core-infra";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { resolveMaxOutputTokens } from "./context-budget.ts";

/** Resolves the product model tier and vision fallback for one Matrix turn. */
export async function resolveTurnModel(
  router: Pick<ModelRouter, "resolve" | "resolveVision" | "checkLocalVLMHealth">,
  session: Session,
  input: SendMessageRequest,
) {
  const pupAutoImage = session.mode === "chat" && input.turnMode === "image";
  const tier = pupAutoImage ? "local" : (input.modelTier ?? session.modelTier);
  let resolved = pupAutoImage
    ? router.resolveVision()
    : router.resolve(tier, session.mode, input.localModelId);
  const media = input.attachments?.some((file) => /^(image|audio)\//i.test(file.mime));
  if (media && resolved.provider === "mlx" && (await router.checkLocalVLMHealth()).ok) {
    resolved = router.resolveVision(resolved.priority, resolved.modelId);
  }
  return { tier, resolved, pupAutoImage };
}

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
      : resolved.provider === "opencode"
        ? config.OPENCODE_CONTEXT_WINDOW
        : config.DEEPSEEK_CONTEXT_WINDOW,
    fallbackMaxOutputTokens: resolved.isLocal
      ? config.MLX_MAX_TOKENS
      : resolved.provider === "opencode"
        ? config.OPENCODE_MAX_OUTPUT_TOKENS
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
