/**
 * Provider model metadata helpers. The OpenAI-compatible `/models` field
 * parsing now lives in `@matrix-agent/core-infra` so model capability profiles
 * and OpenCode registration share one implementation; this module preserves
 * the existing import path and OpenCode-specific capability mapping.
 */
export {
  extractModelMetadata,
  type ProviderModelMetadata,
} from "@matrix-agent/core-infra";

import type { ProviderModelMetadata } from "@matrix-agent/core-infra";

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
