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
    // The file may embed provider API keys (e.g. OPENCODE_ZEN_API_KEY,
    // DEEPSEEK_API_KEY), so it is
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
 * Shared implementation for registering a direct OpenAI-compatible cloud
 * provider in `~/.config/opencode/opencode.json`. OpenCode performs the
 * outbound request, so the API key is stored in its config file, which is
 * written with 0600 permissions and additionally blocked from auto-approved
 * reads and RAG ingestion by the sensitive-file path guard.
 */
async function ensureOpenAICompatibleCloudProvider(options: {
  providerId: string;
  name: string;
  apiKey: string;
  baseUrl: string;
  modelId: string;
  contextWindow: number;
  maxOutputTokens: number;
}): Promise<boolean> {
  const catalog = await fetchProviderModelCatalog(options.baseUrl, options.apiKey);
  const metadata = catalog ? extractModelMetadata(catalog, options.modelId) : null;
  return writeOpencodeProvider(options.providerId, {
    name: options.name,
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: options.baseUrl.replace(/\/+$/, ""),
      apiKey: options.apiKey,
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
  });
}

/**
 * Registers the OpenCode Go (opencode.ai Zen API) OpenAI-compatible provider
 * (`opencode-zen`). Takes precedence over DeepSeek when
 * `OPENCODE_ZEN_API_KEY` is configured. Every chat model in the Zen catalog
 * (GLM, Claude, GPT, Gemini, Grok, Qwen, ...) is registered so Code mode can
 * execute whichever catalog model the user selects; the configured
 * `OPENCODE_ZEN_MODEL` limits are used as fallbacks when the catalog omits
 * them.
 */
export async function ensureOpenCodeZenProviderConfig(config: CoreConfig): Promise<boolean> {
  const apiKey = config.OPENCODE_ZEN_API_KEY?.trim();
  if (!apiKey) return false;

  const baseUrl = config.OPENCODE_ZEN_BASE_URL;
  const defaultModelId = config.OPENCODE_ZEN_MODEL;
  const catalog = await fetchProviderModelCatalog(baseUrl, apiKey);
  const data = Array.isArray((catalog as { data?: unknown[] } | null)?.data)
    ? ((catalog as { data: unknown[] }).data
        .map((item) =>
          item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
            ? (item as Record<string, unknown>)
            : null,
        )
        .filter((entry) => {
          if (!entry) return false;
          // Zen entries declare their kind; only chat models may register.
          const type = entry.type;
          return typeof type !== "string" || type === "chat";
        }) as Array<Record<string, unknown>>)
    : [];

  // The configured default always stays registered even if the catalog is
  // unreachable or omits it.
  const modelsRecord: Record<string, unknown> = {};
  const registerModel = (modelId: string, name?: string) => {
    const metadata = catalog ? extractModelMetadata(catalog, modelId) : null;
    modelsRecord[modelId] = {
      name: name ?? modelId,
      capabilities: toOpencodeCapabilities(metadata),
      limit: {
        context: metadata?.contextWindow ?? config.OPENCODE_ZEN_CONTEXT_WINDOW,
        output: metadata?.maxOutputTokens ?? config.OPENCODE_ZEN_MAX_OUTPUT_TOKENS,
      },
    };
  };
  const entryName = (entry: Record<string, unknown>) =>
    typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : undefined;
  registerModel(defaultModelId);
  for (const entry of data) {
    const modelId = entry.id as string;
    if (modelId !== defaultModelId) registerModel(modelId, entryName(entry));
  }

  return writeOpencodeProvider("opencode-zen", {
    name: "OpenCode Go (Zen)",
    package: "@opencode/ai/providers/openai-compatible",
    settings: {
      baseURL: baseUrl.replace(/\/+$/, ""),
      apiKey,
    },
    models: modelsRecord,
  });
}

/**
 * Registers the direct DeepSeek OpenAI-compatible provider (`deepseek-direct`)
 * so Code mode reaches `https://api.deepseek.com/v1` without the Vercel AI
 * Gateway.
 */
export async function ensureDirectCloudProviderConfig(config: CoreConfig): Promise<boolean> {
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
  });
}
