import type { MastraDBMessage } from "@mastra/core/agent";
import type { InputProcessorOrWorkflow } from "@mastra/core/processors";
import type { MastraCompositeStore } from "@mastra/core/storage";
import type { MastraVector } from "@mastra/core/vector";
import type { Memory, SummarizeConversationResult, SummarizeModel } from "@mastra/memory";
import { PgVector, PostgresStore } from "@mastra/pg";
import type { CoreConfig, EmbeddingProvider, ModelRouter } from "@matrix-agent/core-infra";
import type { ModelTier, Session } from "@matrix-agent/shared-types";
import { createMatrixPgVector } from "../mastra/compat/pg-vector.ts";
import { MatrixOmEventTracker } from "./mastra-om-events.ts";
import {
  buildMatrixMemoryInputProcessors,
  buildMatrixMemoryStatus,
  createMatrixMastraStorage,
  createMatrixMemoryInstance,
} from "./memory-config.ts";
import {
  extractMastraMessageText,
  isMemoryContextNote,
  mapMastraMessageToRecallHit,
} from "./memory-mappers.ts";
import { buildMatrixThreadRecord, resolveMastraThreadId } from "./memory-thread.ts";
import {
  DEFAULT_WORKING_MEMORY_THREAD_ID,
  type MatrixMemoryEngineDeps,
  type MemoryEngineStatus,
  type MemoryRecallHit,
} from "./memory-types.ts";

export { createMatrixPgVector, MatrixPgVector } from "../mastra/compat/pg-vector.ts";
export { MatrixTokenLimiter, wrapToolModelOutput } from "../mastra/compat/token-limiter.ts";
export { createMatrixMastraStorage } from "./memory-config.ts";
export { extractMastraMessageText, isMemoryContextNote } from "./memory-mappers.ts";
export { resolveMastraThreadId } from "./memory-thread.ts";
export {
  DEFAULT_FILTERED_TOOLS,
  DEFAULT_WORKING_MEMORY_THREAD_ID,
  MATRIX_WORKING_MEMORY_TEMPLATE,
  type MatrixMemoryEngineDeps,
  type MemoryEngineStatus,
  type MemoryRecallHit,
  type MemoryThreadSummary,
} from "./memory-types.ts";

/**
 * Unified Memory Engine powered by `@mastra/memory` + `@mastra/pg` +
 * `@mastra/core/processors`.
 *
 * Matrix-specific responsibilities retained here:
 * - Owns the derived recall index mirrored from Matrix's primary
 *   `sessions`/`messages` transcript (`GET /sessions/:id` never reads Mastra).
 * - Maps Mastra threads/messages to Matrix recall/thread/status DTOs.
 *
 * All other capabilities are native Mastra:
 * - Automatic thread & message history lifecycle (`Memory` + `PostgresStore`)
 * - Structured Working Memory template (`scope: "resource"`)
 * - Automatic pgvector Semantic Recall
 * - Input Processor pipeline (`ToolCallFilter`, `MatrixTokenLimiter`)
 * - Native Observational Memory and thread summarization
 */
export class MatrixMemoryEngine {
  private readonly config: CoreConfig;
  private readonly embedder: EmbeddingProvider;
  private readonly modelRouter?: ModelRouter;
  /** Shared Mastra storage adapter; injected into the unified Mastra runtime. */
  readonly storage: MastraCompositeStore | PostgresStore;
  /** Shared Mastra vector adapter; injected into RAG. */
  readonly vector: MastraVector<any> | PgVector;
  /** Native `@mastra/memory` instance passed to Agents and the Network supervisor. */
  readonly memory: Memory;
  readonly resourceId: string;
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

    this.vector = deps.vector ?? createMatrixPgVector(deps.config);
    this.vectorLabel = deps.vector ? "custom-vector" : "@mastra/pg:MatrixPgVector(halfvec)";

    this.omEvents = new MatrixOmEventTracker();
    const { memory, observationalMemoryActive } = createMatrixMemoryInstance(
      deps,
      this.storage,
      this.vector,
    );
    this.memory = memory;
    this.observationalMemoryActive = observationalMemoryActive;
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
        id: resolveMastraThreadId(session),
        title: session.title,
        metadata: {
          mode: session.mode,
          ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
        },
      },
      resource: this.resourceId,
    };
  }

  /** Builds the native `@mastra/core/processors` pipeline for this config. */
  buildInputProcessors(options?: {
    tokenLimit?: number;
    isLocal?: boolean;
    filterAfterToolSteps?: number;
    excludedTools?: string[];
  }): InputProcessorOrWorkflow[] {
    return buildMatrixMemoryInputProcessors(this.config, options);
  }

  /** Ensures an anchor thread exists so resource-scoped API calls always have a valid threadId. */
  private async ensureThread(threadId: string, resourceId: string): Promise<void> {
    const existing = await this.memory.getThreadById({ threadId, resourceId }).catch(() => null);
    if (!existing) {
      await this.memory.saveThread({
        thread: buildMatrixThreadRecord({ threadId, resourceId }),
      });
    }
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
      .map((msg) => mapMastraMessageToRecallHit(msg))
      .filter((hit) => hit.content.length > 0);
  }

  /** Lists recent messages across the resource from `@mastra/memory` (global memory panel). */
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
      .map((msg) => mapMastraMessageToRecallHit(msg))
      .filter((hit) => hit.content.length > 0);
  }

  /**
   * Lists recent messages scoped to one Mastra thread using native
   * `Memory.recall({ threadId })`. Used by per-session context bridges so a
   * shared resource cannot leak another session's transcript into a prompt.
   */
  async listThreadRecentMessages(options: {
    threadId: string;
    resourceId?: string;
    limit?: number;
  }): Promise<MemoryRecallHit[]> {
    const out = await this.memory.recall({
      threadId: options.threadId,
      resourceId: options.resourceId ?? this.resourceId,
      perPage: options.limit ?? 20,
      orderBy: { field: "createdAt", direction: "DESC" },
      threadConfig: { lastMessages: false },
    });
    return out.messages
      .map((msg) => mapMastraMessageToRecallHit(msg))
      .filter((hit) => hit.content.length > 0);
  }

  /**
   * Saves an explicit fact, decision, or cross-mode digest into `@mastra/memory`
   * so it is persisted and indexed into semantic recall embeddings.
   */
  async saveContextNote(input: {
    sessionId?: string | null;
    /** Explicit Mastra thread id; takes precedence over `sessionId`. */
    threadId?: string | null;
    /** Deterministic id used by idempotent bridge writers; user notes keep random UUIDs. */
    id?: string;
    content: string;
    kind?: MemoryRecallHit["kind"];
    sourceMode?: MemoryRecallHit["sourceMode"];
    importance?: number;
    metadata?: Record<string, unknown>;
  }): Promise<{ id: string; threadId: string }> {
    const threadId = input.threadId ?? input.sessionId ?? DEFAULT_WORKING_MEMORY_THREAD_ID;
    await this.ensureThread(threadId, this.resourceId);
    const id = input.id ?? crypto.randomUUID();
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

  /** Best-effort native thread deletion when a Matrix session is removed. */
  async deleteThread(threadId: string): Promise<void> {
    const existing = await this.memory
      .getThreadById({ threadId, resourceId: this.resourceId })
      .catch(() => null);
    if (!existing) return;
    await this.memory.deleteThread(threadId).catch(() => {});
  }

  /**
   * Truncates a `@mastra/memory` thread's conversation to its oldest
   * `keepCount` messages so Matrix UI history withdrawal/editing stays
   * synchronized with the model's native Mastra memory context.
   *
   * Matrix context notes (`saveContextNote`, metadata.matrixKind) are memory
   * annotations that never appear as product UI transcript rows; they do not
   * consume `keepCount` and are preserved across UI truncation. Without this,
   * UI turn counts would drift from Mastra's stored messages whenever notes
   * were saved into the session thread.
   */
  async truncateThreadMessages(threadId: string, keepCount: number): Promise<number> {
    const safeKeep = Math.max(0, Math.trunc(keepCount));
    // Do not swallow storage errors here: callers rely on a thrown error to
    // abort the Matrix transcript truncation so both histories stay aligned.
    // `getThreadById` returns null when the thread genuinely does not exist.
    const existing = await this.memory.getThreadById({
      threadId,
      resourceId: this.resourceId,
    });
    if (!existing) return 0;

    const { messages } = await this.memory.recall({
      threadId,
      resourceId: this.resourceId,
      perPage: false,
      orderBy: { field: "createdAt", direction: "ASC" },
    });

    const conversation = messages.filter((message) => !isMemoryContextNote(message));
    if (conversation.length <= safeKeep) return 0;
    const toDelete = conversation
      .slice(safeKeep)
      .map((m) => m.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (toDelete.length === 0) return 0;

    await this.memory.deleteMessages(toDelete);
    return toDelete.length;
  }

  /**
   * Deletes explicit context notes by stored message ID through Mastra's
   * native `Memory.deleteMessages()` so both storage rows and semantic-recall
   * vector entries are removed. User-saved facts and long-term notes use
   * unrelated IDs and are never targeted by this path.
   */
  async deleteContextNotes(ids: readonly string[]): Promise<number> {
    const unique = [
      ...new Set(ids.filter((id): id is string => typeof id === "string" && id.length > 0)),
    ];
    if (unique.length === 0) return 0;
    await this.memory.deleteMessages(unique);
    return unique.length;
  }

  /**
   * Batch-checks which message IDs already exist in a Mastra thread using
   * Mastra's native `MemoryStorage.listMessagesById()` (SQL `WHERE id IN (...)`).
   * MemoryBridge uses this with deterministic bridge message IDs so incremental
   * sync never has to load the entire thread history.
   */
  async findThreadMessageIds(
    threadId: string,
    messageIds: readonly string[],
  ): Promise<Set<string>> {
    const unique = [
      ...new Set(messageIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
    ];
    if (unique.length === 0) return new Set();
    const memoryStore = await this.memory.storage.getStore("memory");
    if (!memoryStore) {
      throw new Error("Mastra memory storage domain is unavailable");
    }
    const found = new Set<string>();
    const batchSize = 200;
    for (let i = 0; i < unique.length; i += batchSize) {
      const batch = unique.slice(i, i + batchSize);
      const { messages } = await memoryStore.listMessagesById({ messageIds: batch });
      for (const message of messages) {
        if (
          typeof message.id === "string" &&
          message.id.length > 0 &&
          (!message.threadId || message.threadId === threadId)
        ) {
          found.add(message.id);
        }
      }
    }
    return found;
  }

  /**
   * Returns the ordered messages stored in a Mastra thread (read-only).
   * Used by consistency checks/tests between `@mastra/memory` history and the
   * product `messages` transcript owned by Matrix.
   */
  async listThreadMessages(threadId: string): Promise<
    Array<{
      id: string;
      role: string;
      content: string;
      createdAt: string;
      contextNote: boolean;
      metadata: Record<string, unknown>;
    }>
  > {
    const existing = await this.memory
      .getThreadById({ threadId, resourceId: this.resourceId })
      .catch(() => null);
    if (!existing) return [];
    const { messages } = await this.memory.recall({
      threadId,
      resourceId: this.resourceId,
      perPage: false,
      orderBy: { field: "createdAt", direction: "ASC" },
    });
    return messages.map((message) => {
      const rawMeta =
        message.content &&
        typeof message.content === "object" &&
        "metadata" in message.content &&
        message.content.metadata &&
        typeof message.content.metadata === "object"
          ? (message.content.metadata as Record<string, unknown>)
          : {};
      return {
        id: message.id,
        role: message.role,
        content: extractMastraMessageText(message),
        createdAt:
          message.createdAt instanceof Date
            ? message.createdAt.toISOString()
            : String(message.createdAt),
        contextNote: isMemoryContextNote(message),
        metadata: rawMeta,
      };
    });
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
      model = this.modelRouter.resolve(options?.modelTier ?? "local", "chat").model;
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

  /** Returns diagnostic status of the `@mastra/memory` subsystem and active processors. */
  getStatus(): MemoryEngineStatus {
    return buildMatrixMemoryStatus({
      config: this.config,
      embedder: this.embedder,
      resourceId: this.resourceId,
      storageLabel: this.storageLabel,
      vectorLabel: this.vectorLabel,
      observationalMemoryActive: this.observationalMemoryActive,
      trackedEvents: this.omEvents.getSnapshot().totalEvents,
    });
  }
}
