import type { ModelTier } from "@matrix-agent/shared-types";
import { displayModelLabel, formatModelDisplayName } from "@matrix-agent/shared-types";

export function localModelLabel(modelId?: string): string {
  return displayModelLabel(modelId) || "Local MLX";
}

type CloudSourceLabel = "MLX" | "DeepSeek" | "OpenCode";

export function resolveModelDisplay(
  tier: ModelTier,
  cloudModel?: string,
  localModelId?: string,
  cloudProvider?: string,
): { shortName: string; fullModel: string; source: CloudSourceLabel } {
  if (tier === "cloud-fast") {
    const modelId = cloudModel?.trim() || "deepseek-flash";
    return {
      shortName: formatModelDisplayName(modelId),
      fullModel: modelId,
      source: cloudProvider === "opencode" ? "OpenCode" : "DeepSeek",
    };
  }
  const modelId = localModelId ?? "local-mlx-model";
  return {
    shortName: localModelLabel(modelId),
    fullModel: modelId,
    source: "MLX",
  };
}
