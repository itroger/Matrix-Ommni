import { type LocalMlxChannel, requiresVlmChannel } from "@matrix-agent/shared-types";
import type { CoreConfig } from "../config.ts";

export type { LocalMlxChannel };
export { requiresVlmChannel };

/** Selects the local MLX server that can host `modelId`. */
export function localModelProvider(
  config: Pick<CoreConfig, "MLX_VLM_MODEL">,
  modelId: string,
): LocalMlxChannel {
  return modelId === config.MLX_VLM_MODEL || requiresVlmChannel(modelId) ? "mlx-vlm" : "mlx";
}
