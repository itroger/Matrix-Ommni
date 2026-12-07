import { displayModelLabel, formatModelDisplayName } from "@matrix-agent/shared-types";
import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";

export function localModelLabel(modelId?: string): string {
  return displayModelLabel(modelId) || "Local MLX";
}

export type CloudSourceLabel = "MLX" | "OpenCode Go" | "DeepSeek";

export function resolveModelDisplay(
  mode: InteractionMode,
  tier: ModelTier,
  cloudConfigured: boolean,
  cloudModel?: string,
  cloudProvider?: string,
  localModelId?: string,
): { shortName: string; fullModel: string; source: CloudSourceLabel } {
  if (tier === "cloud-reasoning" || tier === "cloud-fast") {
    const modelId = cloudModel?.trim() || "deepseek-flash";
    return {
      shortName: formatModelDisplayName(modelId),
      fullModel: modelId,
      source: cloudProvider === "opencode-zen" ? "OpenCode Go" : "DeepSeek",
    };
  }
  void cloudConfigured;
  void mode;
  const modelId = localModelId ?? "local-mlx-model";
  return {
    shortName: localModelLabel(modelId),
    fullModel: modelId,
    source: "MLX",
  };
}
