import { formatModelDisplayName } from "@matrix-agent/shared-types";
import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";

export function localModelLabel(modelId?: string): string {
  if (!modelId) return "Local MLX";
  const lower = modelId.toLowerCase();
  if (lower.includes("26b")) return "Gemma 4 26B A4B";
  if (lower.includes("e4b")) return "Gemma 4 E4B OptiQ";
  return formatModelDisplayName(modelId.split("/").pop() ?? modelId);
}

export function resolveModelDisplay(
  mode: InteractionMode,
  tier: ModelTier,
  cloudConfigured: boolean,
  cloudModel?: string,
  localModelId?: string,
): { shortName: string; fullModel: string; source: "MLX" | "DeepSeek" } {
  if (tier === "cloud-reasoning" || tier === "cloud-fast") {
    const modelId = cloudModel?.trim() || "deepseek-flash";
    return {
      shortName: formatModelDisplayName(modelId),
      fullModel: modelId,
      source: "DeepSeek",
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
