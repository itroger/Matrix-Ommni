import type { InteractionMode, ModelTier } from "./generated/contracts.ts";

/** Cross-client defaults that must match the server's CoreConfig defaults. */

/** Default local MLX model (image-text; served by the MLX Swift VLM channel). */
export const DEFAULT_MLX_MODEL = "mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit";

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
