import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CoreConfig } from "@matrix-agent/core-infra";
import { extractModelMetadata, toOpencodeCapabilities } from "./model-metadata.ts";

/**
 * Merges a provider entry into `~/.config/opencode/opencode.json` so OpenCode
 * 2.x can execute the models Matrix resolves (local MLX or direct DeepSeek).
 */
export function writeOpencodeProvider(
  providerId: string,
  providerConfig: Record<string, unknown>,
): boolean {
  try {
    const configDir = join(homedir(), ".config", "opencode");
    const configPath = join(configDir, "opencode.json");
    mkdirSync(configDir, { recursive: true });

    let existing: Record<string, unknown> = {};
    if (existsSync(configPath)) {
      try {
        existing = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
      } catch {
        existing = {};
      }
    }

    const providers =
      (existing.providers && typeof existing.providers === "object"
        ? (existing.providers as Record<string, unknown>)
        : {}) ?? {};

    providers[providerId] = providerConfig;
    const nextConfig = { ...existing, providers };
    // The file may embed provider API keys (e.g. DEEPSEEK_API_KEY), so it is
    // written with owner-only permissions — never a default 0644.
    writeFileSync(configPath, JSON.stringify(nextConfig, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    // `mode` only applies at creation; re-tighten in case the file already
    // existed with looser permissions.
    chmodSync(configPath, 0o600);
    return true;
  } catch {
    // Non-fatal: OpenCode may already have the provider configured externally.
    return false;
  }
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
 * provider (`mlx-local`) so OpenCode 2.4.5 can execute local Apple Silicon models natively.
 */
export async function ensureLocalMLXProviderConfig(config: CoreConfig): Promise<boolean> {
  const catalog = await fetchProviderModelCatalog(config.MLX_BASE_URL, "local");
  const modelsRecord: Record<string, unknown> = {};
  for (const modelId of config.MLX_MODELS) {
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

  return writeOpencodeProvider("mlx-local", {
    name: "Local MLX (Apple Silicon)",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: config.MLX_BASE_URL.replace(/\/+$/, ""),
      apiKey: "local",
    },
    models: modelsRecord,
  });
}

/**
 * Registers the direct DeepSeek OpenAI-compatible provider (`deepseek-direct`)
 * so Code mode reaches `https://api.deepseek.com/v1` without the Vercel AI
 * Gateway. OpenCode performs the outbound request, so the API key is stored in
 * its config file, which is written with 0600 permissions and additionally
 * blocked from auto-approved reads and RAG ingestion by the sensitive-file
 * path guard.
 */
export async function ensureDirectCloudProviderConfig(config: CoreConfig): Promise<boolean> {
  const apiKey = config.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) return false;

  const modelId = config.DEEPSEEK_MODEL;
  const catalog = await fetchProviderModelCatalog(config.DEEPSEEK_BASE_URL, apiKey);
  const metadata = catalog ? extractModelMetadata(catalog, modelId) : null;
  return writeOpencodeProvider("deepseek-direct", {
    name: "DeepSeek (Direct)",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: config.DEEPSEEK_BASE_URL.replace(/\/+$/, ""),
      apiKey,
    },
    models: {
      [modelId]: {
        name: modelId,
        capabilities: toOpencodeCapabilities(metadata),
        limit: {
          context: metadata?.contextWindow ?? config.DEEPSEEK_CONTEXT_WINDOW,
          output: metadata?.maxOutputTokens ?? config.DEEPSEEK_MAX_OUTPUT_TOKENS,
        },
      },
    },
  });
}
