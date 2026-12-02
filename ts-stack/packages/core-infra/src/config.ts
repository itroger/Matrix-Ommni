import { z } from "zod";

const EnvSchema = z.object({
  OMNI_HOST: z.string().default("0.0.0.0"),
  OMNI_PORT: z.coerce.number().int().positive().default(3000),
  OMNI_AUTH_TOKEN: z.string().optional(),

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
  MLX_MAX_TOKENS: z.coerce.number().int().positive().default(4096),

  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_DEFAULT_MODEL: z.string().default("claude-sonnet-4-20250514"),

  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_BASE_URL: z.string().url().default("https://api.deepseek.com/v1"),
  DEEPSEEK_DEFAULT_MODEL: z.string().default("deepseek-chat"),

  DATABASE_URL: z.string().default("postgres://postgres:postgres@127.0.0.1:5432/omni_agent"),

  EMBEDDING_BASE_URL: z.string().url().default("http://127.0.0.1:8080/v1"),
  EMBEDDING_API_KEY: z.string().default("local"),
  EMBEDDING_MODEL: z.string().default("text-embedding-3-small"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(1536),

  OPENCODE_DEFAULT_WORKSPACE: z.string().default(process.cwd()),
  OPENCODE_SERVER_URL: z.string().url().default("http://127.0.0.1:4096"),

  MCP_ENABLE_APPLE_SCRIPTS: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
});

export type CoreConfig = z.infer<typeof EnvSchema>;

export function loadCoreConfig(env: Record<string, string | undefined> = process.env): CoreConfig {
  return EnvSchema.parse(env);
}
