import { DEFAULT_MLX_MODEL } from "@matrix-agent/shared-types";
import { z } from "zod";

const EnvSchema = z.object({
  OMNI_HOST: z.string().default("127.0.0.1"),
  // Extra Host-header values accepted by the DNS-rebinding guard, on top of
  // loopback + OMNI_HOST. Needed when binding 0.0.0.0 for Tailscale/LAN
  // access: the phone reaches the server as http://100.x.x.x:8080, whose
  // `Host: 100.x.x.x:8080` would otherwise be rejected with 403.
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
  OMNI_PORT: z.coerce.number().int().positive().default(8080),
  OMNI_AUTH_TOKEN: z.string().optional(),
  OMNI_ALLOWED_ORIGINS: z
    .string()
    .default(
      "http://localhost:8080,http://127.0.0.1:8080,http://[::1]:8080,http://localhost:8000,http://127.0.0.1:8000,http://[::1]:8000,http://localhost:4111,http://127.0.0.1:4111,http://[::1]:4111",
    )
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim().replace(/\/+$/, ""))
        .filter(Boolean),
    ),

  MLX_BASE_URL: z.string().url().default("http://127.0.0.1:8081/v1"),
  MLX_DEFAULT_MODEL: z.string().default(DEFAULT_MLX_MODEL),
  MLX_FAST_MODEL: z.string().default(""),
  // Selectable local chat models only. FLUX image/prompt-upsampler models are
  // intentionally excluded from the picker; image mode resolves the VLM
  // channel directly through MLX_VLM_MODEL below. Vision-language models such
  // as Muse-Glimmer are routed to the VLM channel automatically.
  MLX_MODELS: z
    .string()
    .default(
      `${DEFAULT_MLX_MODEL},mlx-community/gemma-4-12B-it-8bit,mlx-community/Muse-Glimmer-1.5-30B-MLX-4bit`,
    )
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  // The Swift VLM server loads the selected chat model for media analysis.
  // MLX_VLM_MODEL is the dedicated image-mode prompt upsampler.
  MLX_VLM_BASE_URL: z.string().url().default("http://127.0.0.1:8082/v1"),
  MLX_VLM_MODEL: z.string().default("mlx-community/flux-3-image-klein-pup-4bit"),
  // Image-mode chat turns run through MLX_VLM_MODEL (the FLUX 3 Klein PUP) as
  // a prompt-upsampling session: PUP's reply — the expanded scene caption —
  // is fed straight into the local image-generation service (image.generate
  // with upsample=false, since the caption is already expanded) and the PNG
  // lands inline in the transcript. Set false/0 to have image-mode turns chat
  // with PUP without auto-generating.
  MLX_VLM_AUTO_IMAGE: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  // Idle budget for one Mastra chat turn's model inference: the deadline is
  // suspended while MCP tools run (image.generate alone takes 1–3 minutes
  // under IMAGEGEN_TIMEOUT_MS) and re-armed on every stream event, so this
  // only fires when the model itself goes silent mid-turn.
  MLX_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  MLX_CHAT_FIRST_TOKEN_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  MLX_CODE_FIRST_TOKEN_TIMEOUT_MS: z.coerce.number().int().positive().default(300_000),
  // Repetition-loop suppression for local gemma models: the Swift server
  // defaults to `repetition_penalty = 0` (off), letting degenerate loops run
  // unbounded. Every chat completion sent to :8081 is injected with a mild
  // penalty over a `MLX_REPETITION_CONTEXT_SIZE`-token window; the streaming
  // degeneration guard (`streaming/degeneration-guard.ts`) remains the
  // backstop. Set the penalty to 0 to disable injection.
  MLX_REPETITION_PENALTY: z.coerce.number().min(0).default(1.1),
  MLX_REPETITION_CONTEXT_SIZE: z.coerce.number().int().min(0).default(64),
  // Fallbacks used only when the local `/models` endpoint does not report limits.
  MLX_CONTEXT_WINDOW: z.coerce.number().int().positive().default(32_768),
  MLX_MAX_TOKENS: z.coerce.number().int().positive().default(8192),
  // Optional per-model capability overrides, e.g.
  // {"mlx-community/custom-model":{"contextWindow":65536,"maxTools":6,"supportsVision":true}}.
  // Exact model IDs take precedence; a key matching a substring of the model ID
  // is used as a fallback. Provider `/models` metadata still wins for limits it reports.
  MODEL_PROFILE_OVERRIDES_JSON: z.string().optional(),
  // Minimum spacing between background evaluation tasks entering the shared
  // local MLX hardware queue. 0 disables spacing.
  MLX_BACKGROUND_EVAL_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(750),

  // DeepSeek direct connection (OpenAI-compatible, no gateway in between).
  DEEPSEEK_BASE_URL: z.string().url().default("https://api.deepseek.com/v1"),
  DEEPSEEK_API_KEY: z.string().optional(),
  DEEPSEEK_MODEL: z.string().default("deepseek-flash"),
  // Fallbacks used only when DeepSeek's `/models` metadata is unavailable.
  DEEPSEEK_CONTEXT_WINDOW: z.coerce.number().int().positive().default(1_048_576),
  DEEPSEEK_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(393_216),

  // OpenCode Go subscription cloud models (OpenAI Responses API).
  // When OPENCODE_API_KEY is set, cloud turns route through OpenCode Go.
  OPENCODE_BASE_URL: z.string().url().default("https://opencode.ai/zen/go/v1"),
  OPENCODE_API_KEY: z.string().optional(),
  OPENCODE_MODEL: z.string().default("deepseek-v4.1-flash"),
  // Fallbacks used only when OpenCode Go's `/models` metadata is unavailable.
  OPENCODE_CONTEXT_WINDOW: z.coerce.number().int().positive().default(200_000),
  OPENCODE_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(32_000),

  DATABASE_URL: z.string().default("postgres://postgres:postgres@127.0.0.1:5432/omni_agent"),

  // Local neural embeddings served by the MLX Swift embeddings server
  // (`start-all.sh` launches it on :8084). EmbeddingGemma-2 natively outputs
  // 2304 dims, matching the vector(2304) pgvector schema.
  EMBEDDING_BASE_URL: z.string().url().default("http://127.0.0.1:8084/v1"),
  EMBEDDING_API_KEY: z.string().default("local"),
  EMBEDDING_MODEL: z.string().default("mlx-community/embeddinggemma-2-8bit"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(2304),
  // Generous enough for the first request, which may download model weights.
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),

  // Local image generation served by `infra/mlx-imagegen/server.py`
  // (`start-all.sh` launches it on :8083). Backed by mlx-vlm / FLUX 3 Image
  // Klein; a full 1024² generation takes 1–3 minutes on Apple Silicon, so the
  // timeout is far larger than the chat/embedding budgets.
  IMAGEGEN_BASE_URL: z.string().url().default("http://127.0.0.1:8083"),
  IMAGEGEN_MODEL: z.string().default("mlx-community/flux-3-image-klein-bf16"),
  IMAGEGEN_TIMEOUT_MS: z.coerce.number().int().positive().default(600_000),

  OPENCODE_AUTOSTART: z
    .string()
    .optional()
    .transform((value) => value === "true"),
  OPENCODE_PORT: z.string().optional(),
  OPENCODE_DEFAULT_WORKSPACE: z.string().default(process.cwd()),
  OPENCODE_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  // Controls all three optional Mastra delegation tools in Code mode:
  // - `auto`: Mastra may propose one delegated OpenCode task for complex work
  // - `manual`: only exposed for explicit `@opencode <task>` Code turns
  // - `off`: disables all OpenCode tools in Mastra; explicit OpenCode native
  //   endpoints (`/opencode/*`, `/sessions/:id/command`, `/sessions/:id/skill`)
  //   remain unaffected.
  OPENCODE_DELEGATION: z.enum(["off", "manual", "auto"]).default("auto"),
  OPENCODE_SERVER_URL: z.string().url().optional(),
  OPENCODE_SERVER_USERNAME: z.string().default("opencode"),
  OPENCODE_SERVER_PASSWORD: z.string().optional(),
  // Idle budget, not a total turn limit. OpenCode events re-arm it; active
  // tools and approval waits suspend it so long-running turns can finish.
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
  // Optional JSON configuration for external MCP servers (stdio or Streamable HTTP)
  // mounted via `@mastra/mcp` MCPClient. Shape: an object keyed by server id.
  MCP_SERVERS_JSON: z.string().optional(),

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

  // Mastra Voice (@mastra/core/voice): STT / TTS / Realtime Voice Streaming.
  // Supports OpenAI-compatible local servers (mlx-audio, speaches, kokoro-fastapi,
  // whisper.cpp) as well as cloud OpenAI endpoints. On macOS, TTS falls back to
  // native `say` when no HTTP TTS endpoint is configured so voice works locally
  // with zero external credentials.
  OPENAI_API_KEY: z.string().optional(),
  VOICE_STT_BASE_URL: z.string().url().optional(),
  VOICE_STT_API_KEY: z.string().optional(),
  VOICE_STT_MODEL: z.string().default("whisper-1"),
  VOICE_TTS_BASE_URL: z.string().url().optional(),
  VOICE_TTS_API_KEY: z.string().optional(),
  VOICE_TTS_MODEL: z.string().default("tts-1"),
  VOICE_TTS_SPEAKER: z.string().default("alloy"),
  VOICE_TTS_FALLBACK_MACOS_SAY: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  VOICE_REALTIME_URL: z.string().optional(),
  VOICE_REALTIME_API_KEY: z.string().optional(),
  VOICE_REALTIME_MODEL: z.string().default("gpt-4o-realtime-preview"),
  VOICE_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),

  // Mastra Memory (@mastra/memory + @mastra/pg): automatic thread management,
  // structured Working Memory, semantic recall, and Memory Processors.
  MEMORY_RESOURCE_ID: z.string().default("matrix-chat"),
  MEMORY_LAST_MESSAGES: z.coerce.number().int().positive().default(20),
  MEMORY_MAX_HISTORY_TOKENS: z.coerce.number().int().positive().default(12_000),
  MEMORY_SUMMARIZE_THRESHOLD_TOKENS: z.coerce.number().int().positive().default(16_000),
  MEMORY_FILTER_TOOL_STEPS: z.coerce.number().int().min(0).default(2),

  // Mastra Studio CLI & @mastra/hono server adapter
  MASTRA_API_PREFIX: z
    .string()
    .default("/api/mastra")
    .transform((v) => {
      const trimmed = v.trim().replace(/\/+$/, "");
      if (!trimmed) return "/api/mastra";
      return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    }),
  MASTRA_STUDIO_PORT: z.coerce.number().int().positive().default(4111),

  // Mastra Deployer (@mastra/deployer-vercel / -cloudflare / -netlify)
  MASTRA_DEPLOYER: z.enum(["none", "vercel", "cloudflare", "netlify"]).default("none"),
  MASTRA_DEPLOYER_VERCEL_MAX_DURATION: z.coerce.number().int().positive().optional(),
  MASTRA_DEPLOYER_VERCEL_MEMORY: z.coerce.number().int().positive().optional(),
  MASTRA_DEPLOYER_VERCEL_REGIONS: z
    .string()
    .default("")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  MASTRA_DEPLOYER_VERCEL_STUDIO: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),
  MASTRA_DEPLOYER_CLOUDFLARE_NAME: z.string().default("matrix-agent-mastra"),
  MASTRA_DEPLOYER_CLOUDFLARE_COMPATIBILITY_DATE: z.string().default("2025-04-01"),
  MASTRA_DEPLOYER_NETLIFY_TARGET: z.enum(["serverless", "edge"]).default("serverless"),

  // Mastra Guardrails (@mastra/core/processors Input & Output Processors)
  GUARDRAILS_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  GUARDRAILS_UNICODE_NORMALIZE: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  GUARDRAILS_INPUT_REGEX_STRATEGY: z.enum(["off", "warn", "redact", "block"]).default("redact"),
  GUARDRAILS_OUTPUT_REGEX_STRATEGY: z.enum(["off", "warn", "redact", "block"]).default("redact"),
  GUARDRAILS_REGEX_PRESETS: z
    .string()
    .default("secrets")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(
          (s): s is "pii" | "secrets" | "urls" => s === "pii" || s === "secrets" || s === "urls",
        ),
    ),
  GUARDRAILS_PROMPT_INJECTION_STRATEGY: z
    .enum(["off", "warn", "block", "filter", "rewrite"])
    .default("off"),
  GUARDRAILS_MODERATION_STRATEGY: z.enum(["off", "warn", "block", "filter"]).default("off"),
  GUARDRAILS_PII_LLM_STRATEGY: z.enum(["off", "warn", "redact", "block"]).default("off"),
  GUARDRAILS_SYSTEM_PROMPT_SCRUBBER: z.enum(["off", "warn", "redact", "block"]).default("off"),
  GUARDRAILS_BATCH_PARTS_SIZE: z.coerce.number().int().min(0).max(50).default(0),
  GUARDRAILS_MAX_PROCESSOR_RETRIES: z.coerce.number().int().min(0).max(5).default(1),

  // Mastra New Scorers (@mastra/core/evals + @mastra/evals): Live Agent sampling
  SCORERS_LIVE_SAMPLING_RATE: z.coerce.number().min(0).max(1).default(0),
  // Background LLM-as-a-judge resource budget. Network/chat evaluations are
  // low-priority background work and must not monopolize the local model:
  // - EVAL_BACKGROUND_ENABLED=false skips automatic network evaluation judges
  // - local judge calls are serialized and spaced by MIN_INTERVAL_MS
  // - oversized judge inputs/contexts are clipped before scoring
  // - automatic background turns cap how many LLM-judge metrics are run
  EVAL_BACKGROUND_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  EVAL_LOCAL_JUDGE_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  EVAL_LOCAL_JUDGE_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(250),
  EVAL_JUDGE_MAX_INPUT_CHARS: z.coerce.number().int().min(500).max(64_000).default(6_000),
  EVAL_BACKGROUND_MAX_LLM_METRICS: z.coerce.number().int().min(0).max(8).default(4),

  // Mastra Streaming (@mastra/core/stream): smoothStream & replay caching
  MASTRA_STREAM_SMOOTHING: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),
  MASTRA_STREAM_SMOOTH_DELAY_MS: z.coerce.number().int().min(0).max(200).default(10),
  MASTRA_STREAM_SMOOTH_CHUNKING: z.enum(["word", "line"]).default("word"),

  // Mastra Observability (@mastra/core/observability, new Mastra({ observability }), scoreTraces)
  OBSERVABILITY_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  OBSERVABILITY_SERVICE_NAME: z.string().trim().min(1).default("matrix-agent-mastra"),
  OBSERVABILITY_SAMPLING: z.enum(["always", "never", "ratio"]).default("always"),
  OBSERVABILITY_SAMPLING_RATIO: z.coerce.number().min(0).max(1).default(1),
  OBSERVABILITY_INCLUDE_INTERNAL_SPANS: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),
  OBSERVABILITY_EXCLUDE_SPAN_TYPES: z
    .string()
    .default("model_chunk")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  OBSERVABILITY_REDACT_SENSITIVE_DATA: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  OBSERVABILITY_MAX_STRING_LENGTH: z.coerce.number().int().min(256).max(524_288).default(16_384),
  /** Full OTLP/HTTP-JSON traces endpoint (e.g. `http://localhost:4318/v1/traces`). */
  OBSERVABILITY_OTLP_ENDPOINT: z.string().trim().url().optional(),

  // Mastra Observational Memory (@mastra/core/memory/om-events + @mastra/memory)
  MEMORY_OBSERVATIONAL_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),
  MEMORY_OBSERVATIONAL_SCOPE: z.enum(["thread", "resource"]).default("thread"),
  MEMORY_OBSERVATIONAL_MESSAGE_TOKENS: z.coerce.number().int().positive().default(30_000),
  MEMORY_OBSERVATIONAL_OBSERVATION_TOKENS: z.coerce.number().int().positive().default(40_000),
  MEMORY_OBSERVATIONAL_ASYNC_BUFFERING: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((value) => value === "true" || value === "1"),

  // Mastra Schedules (@mastra/core/schedules)
  MASTRA_SCHEDULER_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  MASTRA_SCHEDULER_POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(15_000),
  MASTRA_SCHEDULER_TIMEZONE: z.string().trim().min(1).default("UTC"),

  // Mastra Background Tasks (@mastra/core/background-tasks)
  MASTRA_BG_TASKS_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  MASTRA_BG_TASKS_PER_AGENT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  MASTRA_BG_TASKS_DEFAULT_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300_000),
  MASTRA_BG_TASKS_BACKPRESSURE: z.enum(["queue", "reject"]).default("queue"),

  // Mastra Auth (@mastra/core/auth)
  MASTRA_AUTH_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  MASTRA_AUTH_PUBLIC_PATHS: z
    .string()
    .default("/health,/.well-known/agent-card.json")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),

  // Mastra Logger (@mastra/core/logger)
  MASTRA_LOG_LEVEL: z.enum(["debug", "info", "warn", "error", "none"]).default("info"),
  MASTRA_LOG_BUFFER_SIZE: z.coerce.number().int().min(50).max(10_000).default(500),
  MASTRA_LOG_TRACE_CORRELATION: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  MASTRA_LOG_EXPORT_OBSERVABILITY: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),

  // Mastra A2A Protocol (@mastra/core/a2a)
  A2A_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((value) => value === "true" || value === "1"),
  A2A_BASE_URL: z.string().url().optional(),
  // Optional JSON array of remote A2A peer agents: [{ id, name, url, protocolVersion?, headers? }]
  A2A_PEERS_JSON: z.string().optional(),
});

export type CoreConfig = z.infer<typeof EnvSchema>;

export function loadCoreConfig(env: Record<string, string | undefined> = process.env): CoreConfig {
  return EnvSchema.parse(env);
}
