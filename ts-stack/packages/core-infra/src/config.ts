import { z } from "zod";

const EnvSchema = z.object({
  OMNI_HOST: z.string().default("127.0.0.1"),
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
  MLX_MAX_TOKENS: z.coerce.number().int().positive().default(8192),

  AI_GATEWAY_API_KEY: z.string().optional(),
  AI_GATEWAY_BASE_URL: z.string().url().default("https://ai-gateway.vercel.sh/v1"),
  AI_GATEWAY_MODEL: z.string().default("deepseek/deepseek-v4.1-flash-1017"),

  DATABASE_URL: z.string().default("postgres://postgres:postgres@127.0.0.1:5432/omni_agent"),

  EMBEDDING_BASE_URL: z.string().url().default("http://127.0.0.1:8080/v1"),
  EMBEDDING_API_KEY: z.string().default("local"),
  EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1536),

  OPENCODE_DEFAULT_WORKSPACE: z.string().default(process.cwd()),
  OPENCODE_SERVER_URL: z.string().url().default("http://127.0.0.1:4096"),
  OPENCODE_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // Whether a Matrix recall/regenerate also restores workspace files through
  // OpenCode's snapshot revert. Default false: only the conversation is undone.
  OPENCODE_REVERT_FILES: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),

  // Additional roots allowed for RAG ingestion. The active workspace is always
  // allowed; leave empty to keep ingestion inside the workspace only.
  OMNI_RAG_ALLOWED_ROOTS: z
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
});

export type CoreConfig = z.infer<typeof EnvSchema>;

export function loadCoreConfig(env: Record<string, string | undefined> = process.env): CoreConfig {
  return EnvSchema.parse(env);
}
