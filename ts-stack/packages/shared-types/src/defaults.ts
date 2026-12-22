import type { InteractionMode, ModelTier } from "./generated/contracts.ts";

/** Cross-client defaults that must match the server's CoreConfig defaults. */

/** Default local MLX model (served by the MLX Swift text channel). */
export const DEFAULT_MLX_MODEL = "mlx-community/gemma-4-26b-a4b-it-4bit";

/**
 * Default routing tier for every mode, workflow, and background task.
 * Cloud inference (`cloud-fast`) must always be selected explicitly so a
 * configured DEEPSEEK_API_KEY never causes unexpected external requests.
 */
export const DEFAULT_MODEL_TIER: ModelTier = "local";

/** Per-mode initial model tier: both chat and code boot with local MLX. */
export const DEFAULT_MODEL_TIER_BY_MODE: Record<InteractionMode, ModelTier> = {
  chat: DEFAULT_MODEL_TIER,
  code: DEFAULT_MODEL_TIER,
};
