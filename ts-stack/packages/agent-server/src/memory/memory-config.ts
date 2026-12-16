import { type InputProcessorOrWorkflow, ToolCallFilter } from "@mastra/core/processors";
import { Memory } from "@mastra/memory";
import { PostgresStore } from "@mastra/pg";
import type { CoreConfig, EmbeddingProvider, MatrixPostgresStore } from "@matrix-agent/core-infra";
import { createMastraEmbeddingModel } from "../mastra/compat/embedding-model.ts";
import { MatrixTokenLimiter } from "../mastra/compat/token-limiter.ts";
import {
  DEFAULT_FILTERED_TOOLS,
  MATRIX_WORKING_MEMORY_TEMPLATE,
  type MatrixMemoryEngineDeps,
  type MemoryEngineStatus,
} from "./memory-types.ts";

/**
 * Creates the canonical `@mastra/pg` `PostgresStore` shared by `@mastra/memory`
 * and the unified `Mastra` runtime (workflows, observability, scores, datasets,
 * experiments, schedules, background tasks, channels, Studio / `@mastra/hono`).
 */
export function createMatrixMastraStorage(
  config: Pick<CoreConfig, "DATABASE_URL">,
  pool?: ReturnType<MatrixPostgresStore["getPool"]>,
): PostgresStore {
  if (pool) {
    return new PostgresStore({
      id: "matrix-mastra-storage",
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pool: pool as any,
    });
  }
  return new PostgresStore({
    id: "matrix-mastra-storage",
    connectionString: config.DATABASE_URL,
  });
}

function buildObservationalMemoryOption(
  deps: MatrixMemoryEngineDeps,
): Record<string, unknown> | undefined {
  if (!deps.config.MEMORY_OBSERVATIONAL_ENABLED || !deps.modelRouter) return undefined;
  try {
    const omModel = deps.modelRouter.resolve("local", "chat", undefined, {
      priority: "background-memory",
    }).model;
    return {
      model: omModel,
      scope: deps.config.MEMORY_OBSERVATIONAL_SCOPE,
      observation: {
        messageTokens: deps.config.MEMORY_OBSERVATIONAL_MESSAGE_TOKENS,
        ...(deps.config.MEMORY_OBSERVATIONAL_ASYNC_BUFFERING ? {} : { bufferTokens: false }),
      },
      reflection: {
        observationTokens: deps.config.MEMORY_OBSERVATIONAL_OBSERVATION_TOKENS,
      },
    };
  } catch {
    return undefined;
  }
}

/** Builds the native `@mastra/memory` instance and reports whether OM is active. */
export function createMatrixMemoryInstance(
  deps: MatrixMemoryEngineDeps,
  storage: MatrixMemoryEngineDeps["storage"],
  vector: MatrixMemoryEngineDeps["vector"],
): { memory: Memory; observationalMemoryActive: boolean } {
  const maxHistoryTokens = deps.config.MEMORY_MAX_HISTORY_TOKENS;
  const atMaxRemoveTokens = Math.max(1024, Math.floor(maxHistoryTokens * 0.25));
  const observationalMemoryOption = buildObservationalMemoryOption(deps);

  const memory = new Memory({
    storage,
    vector,
    embedder: deps.mastraEmbedder ?? createMastraEmbeddingModel(deps.embedder),
    options: {
      lastMessages: deps.config.MEMORY_LAST_MESSAGES,
      messageHistory: {
        maxTokens: maxHistoryTokens,
        atMaxRemoveTokens,
      },
      semanticRecall: {
        topK: 5,
        messageRange: { before: 1, after: 1 },
        scope: "resource",
        threshold: 0.14,
        indexConfig: {
          type: "hnsw",
          metric: "cosine",
        },
      },
      workingMemory: {
        enabled: true,
        scope: "resource",
        template: MATRIX_WORKING_MEMORY_TEMPLATE,
      },
      ...(observationalMemoryOption
        ? {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            observationalMemory: observationalMemoryOption as any,
          }
        : {}),
      generateTitle: false,
    },
  });

  return { memory, observationalMemoryActive: Boolean(observationalMemoryOption) };
}

function defaultTokenLimits(config: CoreConfig): { local: number; cloud: number } {
  return {
    local: Math.max(4096, Math.floor(config.MLX_CONTEXT_WINDOW * 0.7)),
    cloud: Math.max(16_384, Math.min(128_000, Math.floor(config.DEEPSEEK_CONTEXT_WINDOW * 0.25))),
  };
}

/**
 * Builds the Memory Input Processors pipeline attached to Agent instances:
 * 1. `ToolCallFilter` — strips verbose historical tool calls/results while
 *    preserving recent tool steps and compact model outputs.
 * 2. `MatrixTokenLimiter` — enforces the model's context token budget at the
 *    provider prompt stage without mutating stored messages.
 *
 * Older-turn condensation is owned by `@mastra/memory`'s native Observational
 * Memory, not a bespoke summarization processor.
 */
export function buildMatrixMemoryInputProcessors(
  config: CoreConfig,
  options?: {
    tokenLimit?: number;
    isLocal?: boolean;
    filterAfterToolSteps?: number;
    excludedTools?: string[];
  },
): InputProcessorOrWorkflow[] {
  const isLocal = options?.isLocal ?? true;
  const limits = defaultTokenLimits(config);
  const tokenLimit = options?.tokenLimit ?? (isLocal ? limits.local : limits.cloud);
  const filterAfterToolSteps = options?.filterAfterToolSteps ?? config.MEMORY_FILTER_TOOL_STEPS;
  const excludedTools = options?.excludedTools ?? [...DEFAULT_FILTERED_TOOLS];

  return [
    new ToolCallFilter({
      exclude: excludedTools.length > 0 ? excludedTools : undefined,
      filterAfterToolSteps,
      preserveModelOutput: true,
    }),
    new MatrixTokenLimiter({
      limit: tokenLimit,
      trimMode: "contiguous",
    }),
  ];
}

export function buildMatrixMemoryStatus(args: {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  resourceId: string;
  storageLabel: string;
  vectorLabel: string;
  observationalMemoryActive: boolean;
  trackedEvents: number;
}): MemoryEngineStatus {
  const { config, embedder, resourceId, storageLabel, vectorLabel } = args;
  const embInfo = embedder.getInfo();
  const maxHistoryTokens = config.MEMORY_MAX_HISTORY_TOKENS;
  const limits = defaultTokenLimits(config);
  return {
    engine: "@mastra/memory",
    storage: storageLabel,
    vector: vectorLabel,
    resourceId,
    workingMemory: {
      enabled: true,
      scope: "resource",
      template: MATRIX_WORKING_MEMORY_TEMPLATE,
    },
    semanticRecall: {
      enabled: true,
      scope: "resource",
      topK: 5,
      messageRange: { before: 1, after: 1 },
      threshold: 0.14,
      embeddingModel: embInfo.model,
      embeddingDimensions: embInfo.dimensions,
    },
    processors: {
      messageHistory: {
        lastMessages: config.MEMORY_LAST_MESSAGES,
        maxTokens: maxHistoryTokens,
        atMaxRemoveTokens: Math.max(1024, Math.floor(maxHistoryTokens * 0.25)),
      },
      toolCallFilter: {
        filterAfterToolSteps: config.MEMORY_FILTER_TOOL_STEPS,
        preserveModelOutput: true,
        excludedTools: [...DEFAULT_FILTERED_TOOLS],
      },
      tokenLimiter: {
        defaultLocalLimit: limits.local,
        defaultCloudLimit: limits.cloud,
      },
    },
    observationalMemory: {
      enabled: args.observationalMemoryActive,
      scope: config.MEMORY_OBSERVATIONAL_SCOPE,
      messageTokens: config.MEMORY_OBSERVATIONAL_MESSAGE_TOKENS,
      observationTokens: config.MEMORY_OBSERVATIONAL_OBSERVATION_TOKENS,
      asyncBuffering: config.MEMORY_OBSERVATIONAL_ASYNC_BUFFERING,
      trackedEvents: args.trackedEvents,
    },
  };
}
