export type LocalMlxChannel = "mlx" | "mlx-vlm";

export interface LocalMlxServiceHealth {
  ok: boolean;
}

export interface LocalMlxRegistryEntry {
  kind: string;
  modelId: string;
}

export interface LocalMlxHealthLike {
  mlxLocal?: LocalMlxServiceHealth | null;
  mlxVlm?: LocalMlxServiceHealth | null;
  modelRegistry?: ReadonlyArray<LocalMlxRegistryEntry> | null;
}

export interface LocalMlxRuntimeState {
  ready: boolean;
  localReady: boolean;
  vlmReady: boolean;
}

/**
 * `mlx-swift-lm` exposes some image-text architectures only through
 * `VLMModelFactory` (the VLM server on :8082), not `LLMModelFactory` (:8081).
 * Keep this rule in sync with `localModelProvider` in core-infra.
 */
export function requiresVlmChannel(modelId: string): boolean {
  return /muse[-_ ]?glimmer/i.test(modelId);
}

/**
 * Selects the local MLX channel that serves `modelId`. Clients only know the
 * model id plus the health payload's registry entries; the server additionally
 * routes an explicit `MLX_VLM_MODEL` override and publishes it as kind "vlm".
 */
export function localMlxChannel(
  modelId: string,
  options?: {
    vlmModelId?: string | null;
    modelRegistry?: ReadonlyArray<LocalMlxRegistryEntry> | null;
  },
): LocalMlxChannel {
  if (options?.vlmModelId && modelId === options.vlmModelId) return "mlx-vlm";
  if (options?.modelRegistry?.some((entry) => entry.kind === "vlm" && entry.modelId === modelId)) {
    return "mlx-vlm";
  }
  return requiresVlmChannel(modelId) ? "mlx-vlm" : "mlx";
}

export function localMlxRuntimeState(health?: LocalMlxHealthLike | null): LocalMlxRuntimeState {
  const localReady = health?.mlxLocal?.ok === true;
  const vlmReady = health?.mlxVlm?.ok === true;
  return { ready: localReady || vlmReady, localReady, vlmReady };
}

/** Compact channel summary for runtime status labels: text, VLM, or both. */
export function localMlxChannelLabel(
  state: Pick<LocalMlxRuntimeState, "localReady" | "vlmReady">,
): string {
  if (state.localReady && state.vlmReady) return "text+VLM";
  if (state.vlmReady) return "VLM";
  if (state.localReady) return "text";
  return "none";
}

export function isLocalMlxModelReady(
  health: LocalMlxHealthLike | null | undefined,
  modelId: string,
): boolean {
  const channel = localMlxChannel(modelId, { modelRegistry: health?.modelRegistry });
  return channel === "mlx-vlm" ? health?.mlxVlm?.ok === true : health?.mlxLocal?.ok === true;
}
