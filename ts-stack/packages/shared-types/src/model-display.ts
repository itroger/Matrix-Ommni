/**
 * Human-readable labels for cloud model IDs. Keep this in sync across clients so
 * the UI never shows a bare API alias such as `deepseek-chat` when the concrete
 * model is known.
 */
const CLOUD_MODEL_LABELS: Readonly<Record<string, string>> = {
  "deepseek-flash": "DeepSeek V4.1 Flash",
  "deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
  "deepseek/deepseek-v4.1-flash-1017": "DeepSeek V4.1 Flash 1017",
  "deepseek-chat": "DeepSeek Chat",
  "deepseek-reasoner": "DeepSeek Reasoner",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-air": "GLM-5.3 Air",
  "glm-4.6": "GLM-4.6",
  "glm-4.5": "GLM-4.5",
};

/**
 * Converts a configured cloud model ID into a display name. Unknown IDs are
 * humanized (e.g. `vendor/model-name` → `Vendor Model Name`) so new models do
 * not fall back to a stale hardcoded label.
 */
export function formatModelDisplayName(modelId?: string | null): string {
  const id = modelId?.trim();
  if (!id) return "DeepSeek";

  const known = CLOUD_MODEL_LABELS[id];
  if (known) return known;

  const name = id
    .split(/[-_/]+/)
    .filter(Boolean)
    .map((part) => {
      if (part.toLowerCase() === "deepseek") return "DeepSeek";
      if (part.toLowerCase() === "glm") return "GLM";
      if (part.length <= 3 && /\d/.test(part)) return part.toUpperCase();
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");

  return name || "DeepSeek";
}

/**
 * Unified label for transcript action rows: strips the provider prefix
 * (`mlx-community/gemma-…` → last segment), applies the known MLX friendly
 * names, then falls back to `formatModelDisplayName` so cloud aliases also
 * render human-readable (e.g. `deepseek-flash` → "DeepSeek V4.1 Flash").
 * Returns "" for empty input — callers decide their own placeholder.
 */
export function displayModelLabel(modelId?: string | null): string {
  const id = modelId?.trim();
  if (!id) return "";
  const lower = id.toLowerCase();
  if (lower.includes("muse") && lower.includes("glimmer")) return "Muse Glimmer 1.5 30B";
  if (lower.includes("26b")) return "Gemma 4 26B A4B";
  if (lower.includes("12b")) return "Gemma 4 12B";
  if (lower.includes("e4b")) return "Gemma 4 E4B OptiQ";
  if (lower.includes("pup")) return "FLUX 3 Klein PUP 4bit";
  return formatModelDisplayName(id.split("/").pop() ?? id);
}
