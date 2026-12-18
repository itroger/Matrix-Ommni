import type { ProviderModelMetadata } from "@matrix-agent/core-infra";

/**
 * OpenCode-specific provider capability mapping. Shared `/models` metadata
 * parsing lives in `@matrix-agent/core-infra` (`extractModelMetadata`).
 */

/**
 * Converts provider metadata into the shape OpenCode expects when registering a
 * provider model. Unknown capabilities default to the previous matrix behavior
 * (tools + temperature enabled, text input/output).
 */
export function toOpencodeCapabilities(
  metadata: ProviderModelMetadata | null,
): Record<string, unknown> {
  return {
    tools: metadata?.supportsTools ?? true,
    temperature: metadata?.supportsTemperature ?? true,
    input: metadata?.inputModalities?.length ? metadata.inputModalities : ["text"],
    output: metadata?.outputModalities?.length ? metadata.outputModalities : ["text"],
  };
}
