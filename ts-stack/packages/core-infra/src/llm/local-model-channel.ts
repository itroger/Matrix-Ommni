import type { CoreConfig } from "../config.ts";

export type LocalMlxChannel = "mlx" | "mlx-vlm";

/**
 * `mlx-swift-lm` exposes some image-text architectures only through
 * `VLMModelFactory` (the VLM server on :8083), not `LLMModelFactory` (:8080).
 */
export function requiresVlmChannel(modelId: string): boolean {
  return /muse[-_ ]?glimmer/i.test(modelId);
}

/** Selects the local MLX server that can host `modelId`. */
export function localModelProvider(
  config: Pick<CoreConfig, "MLX_VLM_MODEL">,
  modelId: string,
): LocalMlxChannel {
  return modelId === config.MLX_VLM_MODEL || requiresVlmChannel(modelId) ? "mlx-vlm" : "mlx";
}
