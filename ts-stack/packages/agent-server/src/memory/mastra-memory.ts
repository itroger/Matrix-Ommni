import type { MastraDBMessage } from "@mastra/core/agent";
import type {
  MastraMemory,
  StorageThreadType,
  WorkingMemoryTemplate,
} from "@mastra/core/memory";
import {
  TokenLimiterProcessor,
  ToolCallFilter,
  type InputProcessorOrWorkflow,
  type ProcessLLMRequestArgs,
} from "@mastra/core/processors";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { MastraEmbeddingModel, MastraVector } from "@mastra/core/vector";
import {
  Memory,
  type SummarizeConversationResult,
  type SummarizeModel,
} from "@mastra/memory";
import { PgVector, PostgresStore } from "@mastra/pg";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type {
  CoreConfig,
  EmbeddingProvider,
  ModelRouter,
} from "@matrix-agent/core-infra";
import type { ModelTier, Session } from "@matrix-agent/shared-types";
import {
  MatrixOmEventTracker,
  type OmEvent,
  type OmTrackerSnapshot,
} from "./mastra-om-events.ts";

type PromptMessage = ProcessLLMRequestArgs["prompt"][number];
type PromptPart = Extract<PromptMessage, { role: "assistant" | "tool" }>["content"][number];
type ToolResult = Extract<PromptPart, { type: "tool-result" }>;

export function wrapToolModelOutput(value: unknown): ToolResult["output"] {
  if (typeof value === "string") return { type: "text", value };
  return { type: "json", value: JSON.parse(JSON.stringify(value) ?? "null") };
}

function normalizeLegacyToolResult<Part extends PromptPart>(part: Part): Part | ToolResult {
  if (part.type !== "tool-result") return part;
  const output: unknown = part.output;
  if (output && typeof output === "object" && "type" in output) {
    if (output.type === "execution-denied") return part;
    if ("value" in output) {
      if (output.type === "json" || output.type === "error-json") return part;
      if ((output.type === "text" || output.type === "error-text") && typeof output.value === "string") return part;
      if (output.type === "content" && Array.isArray(output.value)) return part;
    }
  }
  // Older MCP history can contain the raw result where Mastra expects an output envelope.
  return { ...part, output: wrapToolModelOutput(output) };
}

function countablePromptPart<Part extends PromptPart>(part: Part): Part | ToolResult {
  if (part.type !== "tool-result") return part;
  // Mastra 1.89 types this hook as V2, but it also receives V3 denial outputs.
  const output = part.output as ToolResult["output"] | { type: "execution-denied"; reason?: string };
  if (output.type !== "execution-denied") return part;
  return {
    ...part,
    output: { type: "error-text", value: output.reason ?? "Tool execution denied" },
  };
}

/**
 * Compatibility subclass of `@mastra/core/processors` `TokenLimiterProcessor`.
 *
 * Verified against `@mastra/core@1.89.0`:
 * - `TokenLimiterProcessor.countPromptMessageTokens()` handles `text`,
 *   `error-text`, `json`, and `error-json` `tool-result` outputs, then falls
 *   through to `for (const entry of part.output.value)` assuming a `content`
 *   array. When V3 `{ type: "execution-denied", reason? }` (no `.value` array)
 *   or legacy unwrapped MCP tool results arrive in prompt history, the native
 *   processor throws `TypeError: part.output.value is not iterable`.
 * - Re-audit on Mastra upgrade (AGENTS.md Rule 16); delete once native
 *   `TokenLimiterProcessor` handles `execution-denied` and legacy results.
 */
export class MatrixTokenLimiter extends TokenLimiterProcessor {
  override async processLLMRequest(args: ProcessLLMRequestArgs) {
    const originals = new Map<PromptMessage, PromptMessage>();
    function mapParts(message: PromptMessage, transform: typeof countablePromptPart): PromptMessage {
      if (message.role !== "tool" && message.role !== "assistant") return message;
      // Keep role and content correlated for the provider prompt types.
      const updated: PromptMessage = message.role === "tool"
        ? { ...message, content: message.content.map(transform) }
        : { ...message, content: message.content.map(transform) };
      return updated.content.every((part, index) => part === message.content[index]) ? message : updated;
    }

    const normalizedPrompt = args.prompt.map((message) => mapParts(message, normalizeLegacyToolResult));
    const prompt = normalizedPrompt.map((message) => {
      const countableMessage = mapParts(message, countablePromptPart);
      if (countableMessage === message) return message;
      originals.set(countableMessage, message);
      return countableMessage;
    });
    const result = await super.processLLMRequest({ ...args, prompt });
    if (!result?.prompt) {
      return normalizedPrompt.some((message, index) => message !== args.prompt[index])
        ? { ...result, prompt: normalizedPrompt }
        : result;
    }
    if (originals.size === 0) return result;
    return { ...result, prompt: result.prompt.map((message) => originals.get(message) ?? message) };
  }
}

/**
 * Structured Working Memory Markdown template used by `@mastra/memory`.
 *
 * Resource-scoped: Mastra automatically injects this template (and its latest
 * populated content) into the agent's system message via the built-in
 * `WorkingMemory` input processor, and exposes `updateWorkingMemory` so the
 * agent keeps it up to date across all conversation threads.
 */
export const MATRIX_WORKING_MEMORY_TEMPLATE = `# User Profile

## Identity
- **Name**:
- **Role / Occupation**:
- **Location / Timezone**:
- **Preferred Language**:

## Tech Stack & Workspace
- **Primary Languages & Frameworks**:
- **Active Repositories / Projects**:
- **Preferred Tools & Workflows**:

## Communication & Style Preferences
- **Response Style**:
- **Code & Formatting Conventions**:

## Ongoing Goals & Priorities
- **Current Focus**:
- **Upcoming Deadlines / Milestones**:

## Key Facts & Decisions
- **Important Context**:
`;

/**
 * Anchor thread ID used when reading/writing resource-scoped Working Memory
 * or saving cross-mode notes outside a specific chat session.
 */
export const DEFAULT_WORKING_MEMORY_THREAD_ID = "matrix-working-memory-anchor";

/** Default tools whose verbose historical payloads are filtered from older steps. */
export const DEFAULT_FILTERED_TOOLS: readonly string[] = [
  "image.generate",
  "image.edit",
  "rag_ingest_path",
];

export interface MemoryRecallHit {
  id: string;
  sessionId: string | null;
  threadId: string;
  role: string;
  sourceMode: "chat" | "code" | "system";
  kind: "fact" | "preference" | "decision" | "summary" | "code_context";
  content: string;
  importance: number;
  metadata: Record<string, unknown>;
  similarity?: number;
  createdAt: string;
}

export interface MemoryThreadSummary {
  id: string;
  resourceId: string;
  title?: string;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

export interface MemoryEngineStatus {
  engine: "@mastra/memory";
  storage: string;
  vector: string;
  resourceId: string;
  workingMemory: {
    enabled: boolean;
    scope: "resource" | "thread";
    template: string;
  };
  semanticRecall: {
    enabled: boolean;
    scope: "resource" | "thread";
    topK: number;
    messageRange: { before: number; after: number };
    threshold: number;
    embeddingModel: string;
    embeddingDimensions: number;
  };
  processors: {
    messageHistory: {
      lastMessages: number;
      maxTokens: number;
      atMaxRemoveTokens: number;
    };
    toolCallFilter: {
      filterAfterToolSteps: number;
      preserveModelOutput: boolean;
      excludedTools: string[];
    };
    tokenLimiter: {
      defaultLocalLimit: number;
      defaultCloudLimit: number;
    };
  };
  observationalMemory: {
    enabled: boolean;
    scope: "thread" | "resource";
    messageTokens: number;
    observationTokens: number;
    asyncBuffering: boolean;
    trackedEvents: number;
  };
}

export interface MatrixMemoryEngineDeps {
  config: CoreConfig;
  embedder: EmbeddingProvider;
  modelRouter?: ModelRouter;
  /** Optional shared `pg.Pool` (reused from `MatrixPostgresStore` for `PostgresStore` to avoid opening duplicate pools). */
  pool?: ReturnType<MatrixPostgresStore["getPool"]>;
  /** Optional custom storage adapter (defaults to `@mastra/pg` `PostgresStore`). */
  storage?: MastraCompositeStore | PostgresStore;
  /** Optional custom vector adapter (defaults to `MatrixPgVector` extending `@mastra/pg` `PgVector`). */
  vector?: MastraVector<any> | PgVector;
  /** Optional custom embedder (defaults to `createMastraEmbeddingModel(embedder)`). */
  mastraEmbedder?: MastraEmbeddingModel<string>;
}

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

/**
 * Minimal `PgVector` subclass that automatically selects `halfvec` when
 * `dimension > 2000`.
 *
 * Verified against `@mastra/pg@1.40.0`, `@mastra/core@1.89.0`, and
 * `@mastra/memory@1.43.0`:
 * - While `PgVector.createIndex()` natively accepts `vectorType: "halfvec"`,
 *   its default is `"vector"` and `@mastra/core` / `@mastra/memory` internal
 *   semantic-recall and observation index creation calls `vector.createIndex()`
 *   without passing `vectorType`.
 * - PostgreSQL pgvector caps HNSW/IVFFlat indexes on `vector` columns at 2,000
 *   dimensions, whereas `halfvec` supports up to 4,000 dimensions (required for
 *   local EmbeddingGemma-2's 2,304-dim embeddings).
 * - Re-audit on Mastra upgrade (AGENTS.md Rule 16).
 */
export class MatrixPgVector extends PgVector {
  override async createIndex(params: Parameters<PgVector["createIndex"]>[0]): Promise<void> {
    const vectorType =
      params.vectorType ?? (params.dimension > 2000 ? "halfvec" : "vector");
    return super.createIndex({
      ...params,
      vectorType,
    });
  }
}

/**
 * Adapts Matrix's dual-mode `EmbeddingProvider` (local MLX neural embeddings
 * with zero-dependency local hash fallback) to AI SDK's `EmbeddingModelV2<string>`
 * interface consumed by `@mastra/memory`.
 */
export function createMastraEmbeddingModel(
  embedder: EmbeddingProvider,
  input: "passage" | "query" = "passage",
): MastraEmbeddingModel<string> {
  return embedder.asEmbeddingModel(input);
}

/**
 * Extracts plain text from a `MastraDBMessage`'s v2 content payload.
 */
export function extractMastraMessageText(message: MastraDBMessage): string {
  const content = message.content;
  if (!content) return "";
  if (typeof content === "string") return content;
  if (typeof content.content === "string" && content.content.trim().length > 0) {
    return content.content;
  }
  if (Array.isArray(content.parts)) {
    const pieces: string[] = [];
    for (const part of content.parts) {
      if (part && typeof part === "object" && "type" in part) {
        if (part.type === "text" && "text" in part && typeof part.text === "string") {
          pieces.push(part.text);
        }
      }
    }
    return pieces.join("\n").trim();
  }
  return "";
}

/**
 * Unified Memory Engine powered by `@mastra/memory` + `@mastra/pg` +
 * `@mastra/core/processors`.
 *
 * Replaces hand-rolled `MatrixPostgresStore` working-memory & semantic-recall SQL +
 * manual System Prompt concatenation with Mastra's native:
 * - Automatic thread & message history lifecycle (`Memory` + `PostgresStore`)
 * - Structured Working Memory template (`scope: "resource"`, built-in `WorkingMemory` processor & `updateWorkingMemory` tool)
 * - Automatic pgvector Semantic Recall (`MatrixPgVector` + `EmbeddingProvider` V2 adapter)
 * - Input Processor pipeline (`ToolCallFilter`, `TokenLimiterProcessor`)
 * - Native Observational Memory for older-turn condensation
 * - Thread summarization (`Memory.summarizeThread()`)
 *
 * Transcript ownership: `MatrixPostgresStore`'s `sessions`/`messages` tables are the
 * single primary transcript (API/UI history). Mastra threads/messages are a
 * derived recall index kept in sync here; this engine is never used to serve
 * `GET /sessions/:id`.
 */
export class MatrixMemoryEngine {
  private readonly config: CoreConfig;
  private readonly embedder: EmbeddingProvider;
  private readonly modelRouter?: ModelRouter;
  private readonly storage: MastraCompositeStore | PostgresStore;
  private readonly vector: MastraVector<any> | PgVector;
  private readonly memory: Memory;
  private readonly resourceId: string;
  private readonly storageLabel: string;
  private readonly vectorLabel: string;
  private readonly observationalMemoryActive: boolean;
  readonly omEvents: MatrixOmEventTracker;

  constructor(deps: MatrixMemoryEngineDeps) {
    this.config = deps.config;
    this.embedder = deps.embedder;
    this.modelRouter = deps.modelRouter;
    this.resourceId = deps.config.MEMORY_RESOURCE_ID || "matrix-chat";

    this.storage = deps.storage ?? createMatrixMastraStorage(deps.config, deps.pool);
    this.storageLabel =
      this.storage instanceof PostgresStore ? "@mastra/pg:PostgresStore" : "custom-storage";

    this.vector =
      deps.vector ??
      new MatrixPgVector({
        id: "matrix-mastra-vector",
        connectionString: deps.config.DATABASE_URL,
        pgPoolOptions: {
          max: 5,
          idleTimeoutMillis: 30_000,
          connectionTimeoutMillis: 10_000,
        },
      });
    this.vectorLabel = deps.vector ? "custom-vector" : "@mastra/pg:MatrixPgVector(halfvec)";

    const maxHistoryTokens = deps.config.MEMORY_MAX_HISTORY_TOKENS;
    const atMaxRemoveTokens = Math.max(1024, Math.floor(maxHistoryTokens * 0.25));
    this.omEvents = new MatrixOmEventTracker();

    // Optional Observational Memory (@mastra/memory + @mastra/core/memory/om-events).
    // Only enabled when explicitly configured AND an observer model is available.
    let observationalMemoryOption: Record<string, unknown> | undefined;
    if (deps.config.MEMORY_OBSERVATIONAL_ENABLED && deps.modelRouter) {
      try {
        const omModel = deps.modelRouter.resolve("local", "chat").model;
        observationalMemoryOption = {
          model: omModel,
          scope: deps.config.MEMORY_OBSERVATIONAL_SCOPE,
          observation: {
            messageTokens: deps.config.MEMORY_OBSERVATIONAL_MESSAGE_TOKENS,
            ...(deps.config.MEMORY_OBSERVATIONAL_ASYNC_BUFFERING
              ? {}
              : { bufferTokens: false }),
          },
          reflection: {
            observationTokens: deps.config.MEMORY_OBSERVATIONAL_OBSERVATION_TOKENS,
          },
        };
      } catch {
        observationalMemoryOption = undefined;
      }
    }
    this.observationalMemoryActive = Boolean(observationalMemoryOption);

    this.memory = new Memory({
      storage: this.storage,
      vector: this.vector,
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
  }

  /** Returns the underlying `@mastra/memory` `Memory` instance typed for `new Agent({ memory })`. */
  getMemory(): MastraMemory {
    return this.memory;
  }

  /**
   * Returns the underlying Mastra storage adapter (by default the `@mastra/pg`
   * `PostgresStore`) so the unified `Mastra` runtime can share the same store
   * and connection pool across memory, workflows, observability, datasets,
   * schedules, scores, and Studio / `@mastra/hono`.
   */
  getStorage(): MastraCompositeStore | PostgresStore {
    return this.storage;
  }

  /** Returns the shared `@mastra/pg` `MatrixPgVector` (auto-`halfvec`) store. */
  getVectorStore(): MastraVector {
    return this.vector;
  }

  /** Closes the underlying storage and vector pools when owned by `@mastra/pg`. */
  async close(): Promise<void> {
    if (this.vector instanceof PgVector) {
      await this.vector.disconnect();
    }
    if (this.storage instanceof PostgresStore) {
      await this.storage.close();
    }
  }

  /** Returns the configured resource ID (owner of resource-scoped memory). */
  getResourceId(): string {
    return this.resourceId;
  }

  /**
   * Builds the `memory` call option passed to `agent.stream()` / `agent.generate()`
   * so Mastra automatically creates/loads the thread, injects Working Memory and
   * Semantic Recall, and persists the turn.
   */
  getMemoryCallOptions(
    session: Pick<Session, "id" | "title" | "mode" | "workspacePath"> & {
      mastraThreadId?: string | null;
    },
  ): {
    thread: { id: string; title: string; metadata: Record<string, unknown> };
    resource: string;
  } {
    return {
      thread: {
        id: session.mastraThreadId || session.id,
        title: session.title,
        metadata: {
          mode: session.mode,
          ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
        },
      },
      resource: this.resourceId,
    };
  }

  /**
   * Builds the Memory Input Processors pipeline attached to the Chat Agent:
   * 1. `ToolCallFilter` — strips verbose historical tool calls/results while
   *    preserving recent tool steps and compact model outputs.
   * 2. `TokenLimiterProcessor` — enforces the model's context token budget at
   *    the provider prompt stage without mutating stored messages.
   *
   * Older-turn condensation is owned by `@mastra/memory`'s native
   * Observational Memory (configured in the constructor), not a bespoke
   * summarization processor.
   */
  buildInputProcessors(options?: {
    tokenLimit?: number;
    isLocal?: boolean;
    filterAfterToolSteps?: number;
    excludedTools?: string[];
  }): InputProcessorOrWorkflow[] {
    const isLocal = options?.isLocal ?? true;
    const defaultTokenLimit = isLocal
      ? Math.max(4096, Math.floor(this.config.MLX_CONTEXT_WINDOW * 0.7))
      : Math.max(16_384, Math.min(128_000, Math.floor(this.config.DEEPSEEK_CONTEXT_WINDOW * 0.25)));
    const tokenLimit = options?.tokenLimit ?? defaultTokenLimit;

    const filterAfterToolSteps =
      options?.filterAfterToolSteps ?? this.config.MEMORY_FILTER_TOOL_STEPS;
    const excludedTools = options?.excludedTools ?? [...DEFAULT_FILTERED_TOOLS];

    const processors: InputProcessorOrWorkflow[] = [
      new ToolCallFilter({
        exclude: excludedTools.length > 0 ? excludedTools : undefined,
        filterAfterToolSteps,
        preserveModelOutput: true,
      }),
    ];

    processors.push(
      new MatrixTokenLimiter({
        limit: tokenLimit,
        trimMode: "contiguous",
      }),
    );

    return processors;
  }

  /** Ensures an anchor thread exists so resource-scoped API calls always have a valid threadId. */
  private async ensureThread(threadId: string, resourceId: string): Promise<void> {
    const existing = await this.memory.getThreadById({ threadId, resourceId }).catch(() => null);
    if (!existing) {
      await this.memory.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title:
            threadId === DEFAULT_WORKING_MEMORY_THREAD_ID
              ? "Working Memory Profile"
              : "Matrix Session",
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { source: "matrix-agent" },
        },
      });
    }
  }

  /** Reads the structured Working Memory for the resource (or a specific thread). */
  async getWorkingMemory(
    threadId = DEFAULT_WORKING_MEMORY_THREAD_ID,
    resourceId = this.resourceId,
  ): Promise<string> {
    const wm = await this.memory.getWorkingMemory({ threadId, resourceId });
    return wm ?? "";
  }

  /** Returns the configured structured Working Memory template. */
  async getWorkingMemoryTemplate(): Promise<WorkingMemoryTemplate | null> {
    return this.memory.getWorkingMemoryTemplate({});
  }

  /** Updates the resource-scoped Working Memory profile via `@mastra/memory`. */
  async updateWorkingMemory(
    workingMemory: string,
    threadId = DEFAULT_WORKING_MEMORY_THREAD_ID,
    resourceId = this.resourceId,
  ): Promise<{ workingMemory: string; resourceId: string; threadId: string }> {
    const cleaned = workingMemory.trim();
    await this.ensureThread(threadId, resourceId);
    await this.memory.updateWorkingMemory({
      threadId,
      resourceId,
      workingMemory: cleaned,
    });
    return {
      workingMemory: cleaned,
      resourceId,
      threadId,
    };
  }

  /**
   * Performs semantic recall across stored `@mastra/memory` conversations using
   * `memory.recall({ vectorSearchString, ... })`.
   */
  async recallSemantic(
    query: string,
    options?: {
      threadId?: string;
      resourceId?: string;
      topK?: number;
      threshold?: number;
    },
  ): Promise<MemoryRecallHit[]> {
    const trimmed = query.trim();
    if (!trimmed) return [];

    const resourceId = options?.resourceId ?? this.resourceId;
    const threadId = options?.threadId ?? DEFAULT_WORKING_MEMORY_THREAD_ID;
    const topK = options?.topK ?? 8;

    const result = await this.memory.recall({
      threadId,
      resourceId,
      vectorSearchString: trimmed,
      threadConfig: {
        lastMessages: false,
        semanticRecall: {
          topK,
          messageRange: { before: 0, after: 0 },
          scope: "resource",
          threshold: options?.threshold ?? 0.08,
        },
      },
    });

    return result.messages
      .map((msg) => this.mapMastraMessageToRecallHit(msg))
      .filter((hit) => hit.content.length > 0);
  }

  /** Lists recent messages across the resource from `@mastra/memory`. */
  async listRecentMessages(options?: {
    resourceId?: string;
    limit?: number;
  }): Promise<MemoryRecallHit[]> {
    const resourceId = options?.resourceId ?? this.resourceId;
    const perPage = options?.limit ?? 20;
    const out = await this.memory.listMessagesByResourceId({
      resourceId,
      perPage,
      orderBy: { field: "createdAt", direction: "DESC" },
    });
    return out.messages
      .map((msg) => this.mapMastraMessageToRecallHit(msg))
      .filter((hit) => hit.content.length > 0);
  }

  /**
   * Saves an explicit fact, decision, or cross-mode digest into `@mastra/memory`
   * so it is persisted and indexed into semantic recall embeddings.
   */
  async saveContextNote(input: {
    sessionId?: string | null;
    content: string;
    kind?: MemoryRecallHit["kind"];
    sourceMode?: MemoryRecallHit["sourceMode"];
    importance?: number;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string; threadId: string }> {
    const threadId = input.sessionId ?? DEFAULT_WORKING_MEMORY_THREAD_ID;
    await this.ensureThread(threadId, this.resourceId);
    const id = crypto.randomUUID();
    const kind = input.kind ?? "fact";
    const sourceMode = input.sourceMode ?? "chat";

    const message: MastraDBMessage = {
      id,
      role: "assistant",
      createdAt: new Date(),
      threadId,
      resourceId: this.resourceId,
      content: {
        format: 2,
        parts: [{ type: "text", text: input.content }],
        content: input.content,
        metadata: {
          matrixKind: kind,
          matrixSourceMode: sourceMode,
          importance: input.importance ?? 0.7,
          ...(input.metadata ?? {}),
        },
      },
    };

    await this.memory.saveMessages({ messages: [message] });
    return { id, threadId };
  }

  /** Lists threads managed by `@mastra/memory`. */
  async listThreads(options?: {
    resourceId?: string;
    page?: number;
    perPage?: number;
  }): Promise<{
    threads: MemoryThreadSummary[];
    total: number;
    page: number;
    perPage: number | false;
    hasMore: boolean;
  }> {
    const resourceId = options?.resourceId ?? this.resourceId;
    const result = await this.memory.listThreads({
      filter: { resourceId },
      page: options?.page ?? 0,
      perPage: options?.perPage ?? 50,
    });
    return {
      threads: result.threads.map((t) => this.mapThread(t)),
      total: result.total,
      page: result.page,
      perPage: result.perPage,
      hasMore: result.hasMore,
    };
  }

  /** Retrieves a single thread by ID. */
  async getThreadById(
    threadId: string,
    resourceId = this.resourceId,
  ): Promise<MemoryThreadSummary | null> {
    const thread = await this.memory.getThreadById({ threadId, resourceId });
    return thread ? this.mapThread(thread) : null;
  }

  /** Synchronizes a Matrix session rename to the underlying `@mastra/memory` thread. */
  async syncThreadTitle(threadId: string, title: string): Promise<void> {
    const existing = await this.memory
      .getThreadById({ threadId, resourceId: this.resourceId })
      .catch(() => null);
    if (!existing) return;
    await this.memory.updateThread({
      id: threadId,
      title,
      metadata: { ...(existing.metadata ?? {}), titlePinned: true },
    });
  }

  /** Deletes a thread (and its messages & vector embeddings) from `@mastra/memory`. */
  async deleteThread(threadId: string): Promise<void> {
    const existing = await this.memory
      .getThreadById({ threadId, resourceId: this.resourceId })
      .catch(() => null);
    if (!existing) return;
    await this.memory.deleteThread(threadId);
  }

  /**
   * Truncates a `@mastra/memory` thread to its oldest `keepCount` messages so
   * Chat mode history withdrawal/editing stays synchronized with the model's
   * native Mastra memory context.
   */
  async truncateThreadMessages(threadId: string, keepCount: number): Promise<number> {
    const safeKeep = Math.max(0, Math.trunc(keepCount));
    const existing = await this.memory
      .getThreadById({ threadId, resourceId: this.resourceId })
      .catch(() => null);
    if (!existing) return 0;

    const { messages } = await this.memory.recall({
      threadId,
      resourceId: this.resourceId,
      perPage: false,
      orderBy: { field: "createdAt", direction: "ASC" },
    });

    if (messages.length <= safeKeep) return 0;
    const toDelete = messages
      .slice(safeKeep)
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (toDelete.length === 0) return 0;

    await this.memory.deleteMessages(toDelete);
    return toDelete.length;
  }

  /**
   * Summarizes a conversation thread in one shot via `@mastra/memory`'s
   * `Memory.summarizeThread()`.
   */
  async summarizeThread(
    threadId: string,
    options?: {
      modelTier?: ModelTier;
      model?: SummarizeModel;
      instructions?: string;
      lastMessages?: number;
      maxInputTokens?: number;
    },
  ): Promise<SummarizeConversationResult> {
    let model: SummarizeModel | undefined = options?.model;
    if (!model && this.modelRouter) {
      model = this.modelRouter.resolve(options?.modelTier ?? "local", "chat")
        .model;
    }
    if (!model) {
      throw new Error("No language model available to summarize thread");
    }

    return this.memory.summarizeThread({
      threadId,
      resourceId: this.resourceId,
      model,
      instructions:
        options?.instructions ??
        "Produce a concise, structured summary of this conversation covering key topics, decisions, user preferences, and open action items.",
      ...(options?.lastMessages !== undefined ? { lastMessages: options.lastMessages } : {}),
      ...(options?.maxInputTokens !== undefined ? { maxInputTokens: options.maxInputTokens } : {}),
    });
  }

  /** Waits for any background `@mastra/memory` work (e.g. vector cleanup) to settle. */
  async settled(): Promise<void> {
    await this.memory.settled();
  }

  /** Returns diagnostic status of the `@mastra/memory` subsystem and active processors. */
  getStatus(): MemoryEngineStatus {
    const embInfo = this.embedder.getInfo();
    const maxHistoryTokens = this.config.MEMORY_MAX_HISTORY_TOKENS;
    return {
      engine: "@mastra/memory",
      storage: this.storageLabel,
      vector: this.vectorLabel,
      resourceId: this.resourceId,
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
          lastMessages: this.config.MEMORY_LAST_MESSAGES,
          maxTokens: maxHistoryTokens,
          atMaxRemoveTokens: Math.max(1024, Math.floor(maxHistoryTokens * 0.25)),
        },
        toolCallFilter: {
          filterAfterToolSteps: this.config.MEMORY_FILTER_TOOL_STEPS,
          preserveModelOutput: true,
          excludedTools: [...DEFAULT_FILTERED_TOOLS],
        },
        tokenLimiter: {
          defaultLocalLimit: Math.max(4096, Math.floor(this.config.MLX_CONTEXT_WINDOW * 0.7)),
          defaultCloudLimit: Math.max(
            16_384,
            Math.min(128_000, Math.floor(this.config.DEEPSEEK_CONTEXT_WINDOW * 0.25)),
          ),
        },
      },
      observationalMemory: {
        enabled: this.observationalMemoryActive,
        scope: this.config.MEMORY_OBSERVATIONAL_SCOPE,
        messageTokens: this.config.MEMORY_OBSERVATIONAL_MESSAGE_TOKENS,
        observationTokens: this.config.MEMORY_OBSERVATIONAL_OBSERVATION_TOKENS,
        asyncBuffering: this.config.MEMORY_OBSERVATIONAL_ASYNC_BUFFERING,
        trackedEvents: this.omEvents.getSnapshot().totalEvents,
      },
    };
  }

  /**
   * Translates and records any `data-om-*` Observational Memory stream chunk
   * via `@mastra/core/memory/om-events` (`omEventFromChunk`).
   */
  processOmStreamChunk(chunk: unknown, fallbackThreadId?: string): OmEvent | undefined {
    return this.omEvents.processChunk(chunk, fallbackThreadId);
  }

  private mapThread(thread: StorageThreadType): MemoryThreadSummary {
    return {
      id: thread.id,
      resourceId: thread.resourceId,
      title: thread.title,
      createdAt:
        thread.createdAt instanceof Date
          ? thread.createdAt.toISOString()
          : String(thread.createdAt),
      updatedAt:
        thread.updatedAt instanceof Date
          ? thread.updatedAt.toISOString()
          : String(thread.updatedAt),
      metadata: thread.metadata,
    };
  }

  private mapMastraMessageToRecallHit(msg: MastraDBMessage): MemoryRecallHit {
    const meta =
      msg.content && typeof msg.content === "object" && "metadata" in msg.content && msg.content.metadata
        ? (msg.content.metadata as Record<string, unknown>)
        : {};
    const kind =
      meta.matrixKind === "preference" ||
      meta.matrixKind === "decision" ||
      meta.matrixKind === "summary" ||
      meta.matrixKind === "code_context"
        ? meta.matrixKind
        : "fact";
    const sourceMode =
      meta.matrixSourceMode === "code" || meta.matrixSourceMode === "system"
        ? meta.matrixSourceMode
        : "chat";
    const similarity =
      typeof (msg as { score?: unknown }).score === "number"
        ? ((msg as { score?: number }).score as number)
        : typeof meta.similarity === "number"
          ? meta.similarity
          : undefined;
    return {
      id: msg.id,
      sessionId: msg.threadId ?? null,
      threadId: msg.threadId ?? DEFAULT_WORKING_MEMORY_THREAD_ID,
      role: msg.role,
      sourceMode,
      kind,
      content: extractMastraMessageText(msg),
      importance: typeof meta.importance === "number" ? meta.importance : 0.7,
      ...(similarity !== undefined ? { similarity } : {}),
      metadata: meta,
      createdAt:
        msg.createdAt instanceof Date ? msg.createdAt.toISOString() : String(msg.createdAt),
    };
  }
}
