import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type CoreConfig,
  extractModelMetadata,
  localModelProvider,
} from "@matrix-agent/core-infra";
import { toOpencodeCapabilities } from "./model-metadata.ts";

/**
 * Merges a provider entry into `~/.config/opencode/opencode.json` so OpenCode
 * 2.x can execute the models Matrix resolves (local MLX or direct DeepSeek).
 */
export function writeOpencodeProvider(
  providerId: string,
  providerConfig: Record<string, unknown>,
  onChanged?: () => void,
): boolean {
  try {
    const configDir = join(os.homedir(), ".config", "opencode");
    const configPath = join(configDir, "opencode.json");
    mkdirSync(configDir, { recursive: true });

    let existing: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      existing = JSON.parse(readFileSync(configPath, "utf8"));
      if (!existing || typeof existing !== "object" || Array.isArray(existing)) return false;
    }

    const entries = existing.providers ?? {};
    if (typeof entries !== "object" || Array.isArray(entries)) return false;
    const providers = { ...entries } as Record<string, unknown>;
    if (isDeepStrictEqual(providers[providerId], providerConfig)) {
      chmodSync(configPath, 0o600);
      return true;
    }

    providers[providerId] = providerConfig;
    const nextConfig = { ...existing, providers };
    // The file may embed provider API keys (e.g. DEEPSEEK_API_KEY), so it is
    // written with owner-only permissions — never a default 0644.
    writeFileSync(configPath, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    // `mode` only applies at creation; re-tighten in case the file already
    // existed with looser permissions.
    chmodSync(configPath, 0o600);
  } catch {
    // Non-fatal: OpenCode may already have the provider configured externally.
    return false;
  }
  onChanged?.();
  return true;
}

/**
 * Reads the provider's OpenAI-compatible `/models` catalog. Providers are not
 * required to expose limits/modalities, so failures are non-fatal and callers
 * fall back to the configured defaults.
 */
export async function fetchProviderModelCatalog(
  baseUrl: string,
  apiKey?: string,
): Promise<unknown | null> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * Ensures `~/.config/opencode/opencode.json` registers the local MLX OpenAI-compatible
 * provider (`mlx-local`) so OpenCode 2.5.1 can execute local Apple Silicon models natively.
 */
export async function ensureLocalMLXProviderConfig(
  config: CoreConfig,
  onChanged?: () => void,
): Promise<boolean> {
  const catalog = await fetchProviderModelCatalog(config.MLX_BASE_URL, "local");
  const modelsRecord: Record<string, unknown> = {};
  for (const modelId of config.MLX_MODELS) {
    if (localModelProvider(config, modelId) !== "mlx") continue;
    const metadata = catalog ? extractModelMetadata(catalog, modelId) : null;
    modelsRecord[modelId] = {
      name: modelId.split("/").pop() ?? modelId,
      capabilities: toOpencodeCapabilities(metadata),
      limit: {
        context: metadata?.contextWindow ?? config.MLX_CONTEXT_WINDOW,
        output: metadata?.maxOutputTokens ?? config.MLX_MAX_TOKENS,
      },
    };
  }

  return writeOpencodeProvider(
    "mlx-local",
    {
      name: "Local MLX (Apple Silicon)",
      package: "@opencode/ai/providers/openai",
      settings: {
        baseURL: config.MLX_BASE_URL.replace(/\/+$/, ""),
        apiKey: "local",
      },
      models: modelsRecord,
    },
    onChanged,
  );
}

/**
 * Shared implementation for registering a direct OpenAI-compatible cloud
 * provider in `~/.config/opencode/opencode.json`. OpenCode performs the
 * outbound request, so the API key is stored in its config file, which is
 * written with 0600 permissions and additionally blocked from auto-approved
 * reads and RAG ingestion by the sensitive-file path guard.
 */
async function ensureOpenAICompatibleCloudProvider(options: {
  providerId: string;
  name: string;
  packageName?: string;
  apiKey: string;
  baseUrl: string;
  headers?: Record<string, string>;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
  onChanged?: () => void;
}): Promise<boolean> {
  const catalog = await fetchProviderModelCatalog(options.baseUrl, options.apiKey);
  const metadata = catalog ? extractModelMetadata(catalog, options.modelId) : null;
  return writeOpencodeProvider(
    options.providerId,
    {
      name: options.name,
      package: options.packageName ?? "@opencode/ai/providers/openai",
      settings: {
        baseURL: options.baseUrl.replace(/\/+$/, ""),
        apiKey: options.apiKey,
        ...(options.headers ? { headers: options.headers } : {}),
      },
      models: {
        [options.modelId]: {
          name: options.modelId,
          capabilities: toOpencodeCapabilities(metadata),
          limit: {
            context: metadata?.contextWindow ?? options.contextWindow,
            output: metadata?.maxOutputTokens ?? options.maxOutputTokens,
          },
        },
      },
    },
    options.onChanged,
  );
}

/**
 * Ensures `~/.config/opencode/opencode.json` registers the local VLM provider
 * (`mlx-vlm-local`, MLX Swift VLM server :8082) with every model served by that
 * channel so Code mode can execute VLM-only models such as Muse-Glimmer and the
 * image-mode PUP model natively.
 */
export async function ensureLocalVlmProviderConfig(
  config: CoreConfig,
  onChanged?: () => void,
): Promise<boolean> {
  const modelIds = [
    ...new Set([...config.MLX_MODELS, config.MLX_DEFAULT_MODEL, config.MLX_VLM_MODEL]),
  ].filter((modelId) => localModelProvider(config, modelId) === "mlx-vlm");
  const catalog = await fetchProviderModelCatalog(config.MLX_VLM_BASE_URL, "local");
  const modelsRecord: Record<string, unknown> = {};
  for (const modelId of modelIds) {
    const metadata = catalog ? extractModelMetadata(catalog, modelId) : null;
    modelsRecord[modelId] = {
      name: modelId.split("/").pop() ?? modelId,
      capabilities: toOpencodeCapabilities(metadata),
      limit: {
        context: metadata?.contextWindow ?? config.MLX_CONTEXT_WINDOW,
        output: metadata?.maxOutputTokens ?? config.MLX_MAX_TOKENS,
      },
    };
  }
  return writeOpencodeProvider(
    "mlx-vlm-local",
    {
      name: "Local MLX VLM (Apple Silicon)",
      package: "@opencode/ai/providers/openai",
      settings: {
        baseURL: config.MLX_VLM_BASE_URL.replace(/\/+$/, ""),
        apiKey: "local",
      },
      models: modelsRecord,
    },
    onChanged,
  );
}

/**
 * Registers the active cloud provider in `~/.config/opencode/opencode.json`:
 * OpenCode Zen (`opencode-cloud`) when `OPENCODE_API_KEY` is configured, or
 * direct DeepSeek (`deepseek-direct`) when `DEEPSEEK_API_KEY` is configured.
 */
export async function ensureDirectCloudProviderConfig(
  config: CoreConfig,
  onChanged?: () => void,
): Promise<boolean> {
  const opencodeKey = config.OPENCODE_API_KEY?.trim();
  if (opencodeKey) {
    return ensureOpenAICompatibleCloudProvider({
      providerId: "opencode-cloud",
      name: "OpenCode Cloud (Go)",
      apiKey: opencodeKey,
      baseUrl: config.OPENCODE_BASE_URL,
      headers: { "x-opencode-session": "matrix-agent" },
      modelId: config.OPENCODE_MODEL,
      contextWindow: config.OPENCODE_CONTEXT_WINDOW,
      maxOutputTokens: config.OPENCODE_MAX_OUTPUT_TOKENS,
      onChanged,
    });
  }

  const apiKey = config.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return false;

  return ensureOpenAICompatibleCloudProvider({
    providerId: "deepseek-direct",
    name: "DeepSeek (Direct)",
    apiKey,
    baseUrl: config.DEEPSEEK_BASE_URL,
    modelId: config.DEEPSEEK_MODEL,
    contextWindow: config.DEEPSEEK_CONTEXT_WINDOW,
    maxOutputTokens: config.DEEPSEEK_MAX_OUTPUT_TOKENS,
    onChanged,
  });
}
