import { z } from "zod";

const EnvSchema = z.object({
  OMNI_HOST: z.string().default("127.0.0.1"),
  // Extra Host-header values accepted by the DNS-rebinding guard, on top of
  // loopback + OMNI_HOST. Needed when binding 0.0.0.0 for Tailscale/LAN
  // access: the phone reaches the server as http://100.x.x.x:3000, whose
  // `Host: 100.x.x.x:3000` would otherwise be rejected with 403.
  // Wildcards are intentionally NOT accepted here — list concrete
  // hostnames/IPs (comma-separated), e.g. "100.64.12.7,tailscale-hostname".
  OMNI_ALLOWED_HOSTS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  OMNI_PORT: z.coerce.number().int().positive().default(3000),
  OMNI_AUTH_TOKEN: z.string().optional(),
  OMNI_ALLOWED_ORIGINS: z
    .string()
    .default(
      "http://localhost:3000,http://127.0.0.1:3000,http://[::1]:3000,http://localhost:3001,http://127.0.0.1:3001,http://[::1]:3001",
    )
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim().replace(/\/+$/, ""))
        .filter(Boolean),
    ),

  MLX_BASE_URL: z.string().url().default("http://127.0.0.1:8080/v1"),
  MLX_DEFAULT_MODEL: z.string().default("mlx-community/gemma-4-26b-a4b-it-4bit"),
  MLX_FAST_MODEL: z.string().default("mlx-community/gemma-4-e4b-it-OptiQ-4bit"),
  MLX_MODELS: z
    .string()
    .default("mlx-community/gemma-4-26b-a4b-it-4bit,mlx-community/gemma-4-e4b-it-OptiQ-4bit")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  MLX_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  // Fallbacks used only when the local `/models` endpoint does not report limits.
  MLX_CONTEXT_WINDOW: z.coerce.number().int().positive().default(32_768),
  MLX_MAX_TOKENS: z.coerce.number().int().positive().default(8192),

  // OpenCode Go (opencode.ai Zen API) direct connection (OpenAI-compatible).
  // Takes precedence over DeepSeek when OPENCODE_ZEN_API_KEY is set.
  OPENCODE_ZEN_BASE_URL: z.string().url().default("https://opencode.ai/zen/v1"),
  OPENCODE_ZEN_API_KEY: z.string().optional(),
  OPENCODE_ZEN_MODEL: z.string().default("glm-5.3"),
  // Fallbacks used only when the Zen `/models` metadata is unavailable.
  // glm-5.3 reports 1M context in the live catalog.
  OPENCODE_ZEN_CONTEXT_WINDOW: z.coerce.number().int().positive().default(1_000_000),
  OPENCODE_ZEN_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(65_536),

  // DeepSeek direct connection (OpenAI-compatible, no gateway in between).
  DEEPSEEK_BASE_URL: z.string().url().default("https://api.deepseek.com/v1"),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_MODEL: z.string().default("deepseek-flash"),
  // Fallbacks used only when DeepSeek's `/models` metadata is unavailable.
  DEEPSEEK_CONTEXT_WINDOW: z.coerce.number().int().positive().default(1_048_576),
  DEEPSEEK_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(393_216),

  DATABASE_URL: z.string().default("postgres://postgres:postgres@127.0.0.1:5432/omni_agent"),

  // Local neural embeddings served by `infra/mlx-embeddings/server.py`
  // (`start-all.sh` launches it on :8081). The 1536-dim pgvector schema is kept
  // by padding/truncating the native model output in EmbeddingProvider.
  EMBEDDING_BASE_URL: z.string().url().default("http://127.0.0.1:8081/v1"),
  EMBEDDING_API_KEY: z.string().default("local"),
  EMBEDDING_MODEL: z.string().default("mlx-community/multilingual-e5-small-mlx"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1536),
  // Generous enough for the first request, which may download model weights.
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  OPENCODE_DEFAULT_WORKSPACE: z.string().default(process.cwd()),
  OPENCODE_SERVER_URL: z.string().url().default("http://127.0.0.1:4096"),
  OPENCODE_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // Whether a Matrix recall/regenerate also restores workspace files through
  // OpenCode's snapshot revert. Default false: only the conversation is undone.
  OPENCODE_REVERT_FILES: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),

  // Roots the workspace browser may traverse. Empty means "$HOME only".
  // Accepts comma-separated absolute paths or "~/..." entries. RAG ingestion
  // is bounded by the same roots — there is no separate RAG allowlist.
  OMNI_WORKSPACE_ROOTS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),

  MCP_ENABLE_APPLE_SCRIPTS: z
    .string()
    .optional()
    .transform((v) => v !== "false"),

  // APNs (token-based .p8) credentials so the agent server can deliver
  // approval notifications and live-activity updates to suspended iOS
  // clients. All four OMNI_APNS_* values must be set together; when unset,
  // push delivery is disabled and approvals surface only over SSE.
  // OMNI_APNS_TOPIC is the app's bundle id (e.g. com.matrixagent.ios).
  OMNI_APNS_KEY_PATH: z.string().optional(),
  OMNI_APNS_KEY_ID: z.string().optional(),
  OMNI_APNS_TEAM_ID: z.string().optional(),
  OMNI_APNS_TOPIC: z.string().optional(),
  OMNI_APNS_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
});

export type CoreConfig = z.infer<typeof EnvSchema>;

export function loadCoreConfig(env: Record<string, string | undefined> = process.env): CoreConfig {
  return EnvSchema.parse(env);
}
