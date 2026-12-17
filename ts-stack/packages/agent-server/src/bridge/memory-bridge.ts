import { createHash } from "node:crypto";
import type { InteractionMode, Message } from "@matrix-agent/shared-types";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { isNativeOpenCodeMessage } from "../engines/opencode-session-sync.ts";
import type { MatrixMemoryEngine, MemoryRecallHit } from "../memory/mastra-memory.ts";

/** First sync only inspects the most recent transcript window so old sessions
 * do not backfill their entire history. Later syncs paginate back to the last
 * already-bridged source message. */
const INITIAL_SYNC_WINDOW = 12;
const HISTORY_PAGE_SIZE = 100;
const MAX_HISTORY_PAGES = 100;
const BRIDGE_METADATA_MARKER = "opencode";
const BRIDGE_SYNC_STATE_KEY = "matrixOpenCodeBridgeSync";

interface BridgeSyncBoundary {
  createdAt: string;
  id: string;
}

interface BridgeSyncState {
  version: 1;
  initializedAt: string;
  /** Oldest Matrix transcript row inspected by the initial sync window. Retries
   * may recover failed/unbridged rows at or after this boundary but never
   * backfill older rows from a legacy session. `null` means the transcript was
   * empty at initialization. */
  boundary: BridgeSyncBoundary | null;
}

interface BridgeThreadStore {
  getThreadById(input: {
    threadId: string;
    resourceId?: string;
  }): Promise<{ metadata?: Record<string, unknown> } | null>;
  saveThread(input: {
    thread: {
      id: string;
      resourceId: string;
      title: string;
      createdAt: Date;
      updatedAt: Date;
      metadata: Record<string, unknown>;
    };
  }): Promise<unknown>;
  updateThreadMetadata?(input: {
    threadId: string;
    resourceId?: string;
    update: (thread: { metadata?: Record<string, unknown> }) => Record<string, unknown> | undefined;
  }): Promise<unknown>;
}

function normalizeBridgeSyncState(raw: unknown): BridgeSyncState | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1 || typeof value.initializedAt !== "string") return null;
  let boundary: BridgeSyncBoundary | null = null;
  if (value.boundary !== null && value.boundary !== undefined) {
    if (typeof value.boundary !== "object") return null;
    const rawBoundary = value.boundary as Record<string, unknown>;
    if (typeof rawBoundary.createdAt !== "string" || typeof rawBoundary.id !== "string") {
      return null;
    }
    boundary = { createdAt: rawBoundary.createdAt, id: rawBoundary.id };
  }
  return { version: 1, initializedAt: value.initializedAt, boundary };
}

function compareMessageOrder(
  message: Pick<Message, "createdAt" | "id">,
  boundary: BridgeSyncBoundary,
): number {
  const byTime = message.createdAt.localeCompare(boundary.createdAt);
  if (byTime !== 0) return byTime;
  return message.id.localeCompare(boundary.id);
}

/**
 * Deterministic Mastra message ID derived from target thread, source session
 * and source message ID. Re-running the same sync (retry, concurrent reentry,
 * process restart) upserts the same row instead of creating a duplicate.
 */
export function bridgeMessageId(threadId: string, sessionId: string, sourceMessageId: string): string {
  const hex = createHash("sha256")
    .update(`matrix-opencode-bridge\0${threadId}\0${sessionId}\0${sourceMessageId}`)
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Cross-mode Memory Bridge between Mastra's unified `@mastra/memory` thread
 * (used by both Chat and Code turns) and external OpenCode native sessions.
 *
 * Data-authority contract:
 * - `@mastra/memory` is the source of truth for LLM conversation history,
 *   Working Memory, and Observational Memory across both Chat and Code turns.
 * - `MatrixPostgresStore` is the source of truth for product UI history,
 *   attachments, session metadata, and multi-device sync state.
 *
 * Because ordinary Code turns now execute directly on Mastra and share the
 * same `@mastra/memory` thread, `syncOnModeSwitch` ONLY distills messages
 * produced by external OpenCode native endpoints (`metadata.engine === "opencode"`)
 * to avoid duplicating turns that Mastra Memory already recorded.
 */
export class MemoryBridge {
  private readonly store: MatrixPostgresStore;
  private readonly bus: SSEEventBus;
  private readonly memoryEngine?: MatrixMemoryEngine;

  constructor(store: MatrixPostgresStore, bus: SSEEventBus, memoryEngine?: MatrixMemoryEngine) {
    this.store = store;
    this.bus = bus;
    this.memoryEngine = memoryEngine;
  }

  /**
   * Synchronizes recent context when switching a session between `chat` and `code`.
   *
   * - `code -> chat`: Ordinary Code turns already run on Mastra and share the
   *   same `@mastra/memory` thread. Only external OpenCode native turns
   *   (`metadata.engine === "opencode"`) are missing from `@mastra/memory` and
   *   therefore distilled into a compact context note.
   * - `chat -> code`: Chat turns are already natively persisted in `@mastra/memory`
   *   by Mastra `Agent.stream()`, so we avoid re-writing duplicate digest messages.
   */
  async syncOnModeSwitch(
    sessionId: string,
    fromMode: InteractionMode,
    toMode: InteractionMode,
  ): Promise<{ bridgedContext: string; entriesSynced: number; writtenEntries: number }> {
    const threadId = await this.resolveThreadId(sessionId);
    let writtenEntries = 0;
    if (fromMode === "code" && this.memoryEngine) {
      writtenEntries = await this.syncOpenCodeMessages(sessionId, threadId, fromMode, toMode);
    }

    const crossModeMemories = await this.listCrossModeMemories(fromMode, 6, threadId);

    this.bus.emit(sessionId, "memory.synced", {
      fromMode,
      toMode,
      entriesSynced: crossModeMemories.length,
      writtenEntries,
    });

    return {
      bridgedContext: this.formatMemoriesForPrompt(crossModeMemories),
      entriesSynced: crossModeMemories.length,
      writtenEntries,
    };
  }

  private async resolveThreadId(sessionId: string): Promise<string> {
    const session = await (this.store.getSession?.(sessionId) ?? Promise.resolve(null)).catch(
      () => null,
    );
    return session?.mastraThreadId || sessionId;
  }

  /**
   * Reads the sync boundary from Mastra's persisted thread metadata. Thread
   * metadata lives in `@mastra/pg` alongside the thread, so first-failure
   * recovery survives process restarts without adding a Matrix-side table.
   */
  private async readBridgeSyncState(threadId: string): Promise<BridgeSyncState | null> {
    if (!this.memoryEngine) return null;
    const memory = this.memoryEngine.memory as unknown as Partial<BridgeThreadStore> | undefined;
    if (typeof memory?.getThreadById !== "function") return null;
    const thread = await memory.getThreadById({
      threadId,
      resourceId: this.memoryEngine.resourceId,
    });
    return normalizeBridgeSyncState(thread?.metadata?.[BRIDGE_SYNC_STATE_KEY]);
  }

  /** Persists the recoverable sync boundary using Mastra native thread metadata. */
  private async saveBridgeSyncState(threadId: string, state: BridgeSyncState): Promise<void> {
    if (!this.memoryEngine) return;
    const memory = this.memoryEngine.memory as unknown as Partial<BridgeThreadStore> | undefined;
    if (
      typeof memory?.getThreadById !== "function" ||
      typeof memory?.saveThread !== "function"
    ) {
      return;
    }
    const resourceId = this.memoryEngine.resourceId;
    const patch = { [BRIDGE_SYNC_STATE_KEY]: state };

    if (typeof memory.updateThreadMetadata === "function") {
      const updated = await memory.updateThreadMetadata({
        threadId,
        resourceId,
        update: () => patch,
      });
      if (updated) return;
      try {
        await memory.saveThread({
          thread: {
            id: threadId,
            resourceId,
            title: "Matrix Session",
            createdAt: new Date(),
            updatedAt: new Date(),
            metadata: { source: "matrix-agent", ...patch },
          },
        });
        return;
      } catch (error) {
        // A concurrent agent/bridge may have created the thread first; retry
        // the atomic metadata update before surfacing the persistence failure.
        const retried = await memory.updateThreadMetadata({
          threadId,
          resourceId,
          update: () => patch,
        });
        if (retried) return;
        throw error;
      }
    }

    const existing = await memory.getThreadById({ threadId, resourceId });
    if (!existing) {
      await memory.saveThread({
        thread: {
          id: threadId,
          resourceId,
          title: "Matrix Session",
          createdAt: new Date(),
          updatedAt: new Date(),
          metadata: { source: "matrix-agent", ...patch },
        },
      });
      return;
    }
    await memory.saveThread({
      thread: {
        ...(existing as Record<string, unknown>),
        id: threadId,
        resourceId,
        title: (existing as { title?: string }).title ?? "Matrix Session",
        createdAt: (existing as { createdAt?: Date }).createdAt ?? new Date(),
        updatedAt: new Date(),
        metadata: { ...(existing.metadata ?? {}), ...patch },
      } as never,
    });
  }

  /**
   * Reads Matrix transcript pages newest-to-oldest and returns unbridged native
   * OpenCode messages in chronological order. On first sync only the latest
   * `INITIAL_SYNC_WINDOW` transcript rows are inspected and their oldest row is
   * returned as a persisted boundary; later syncs paginate back until either
   * the first already-bridged source message or that boundary.
   *
   * Bridge notes use deterministic IDs (`bridgeMessageId`), so whether a source
   * message is already bridged is probed with one native batch lookup by
   * message ID per transcript page. This avoids loading the whole Mastra thread
   * (and avoids `filter.metadata`, which `@mastra/pg` evaluates in memory after
   * reading all thread rows).
   */
  private async collectPendingOpenCodeMessages(
    sessionId: string,
    threadId: string,
    options: { firstSync: boolean; boundary: BridgeSyncBoundary | null },
  ): Promise<{ pending: Message[]; boundary: BridgeSyncBoundary | null }> {
    const { firstSync, boundary } = options;
    const newestFirst: Message[] = [];
    let cursor: { beforeCreatedAt?: string; beforeId?: string } | undefined;
    let inspected = 0;
    let oldestInspected: BridgeSyncBoundary | null = null;

    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex++) {
      if (firstSync && inspected >= INITIAL_SYNC_WINDOW) break;
      const pageLimit = firstSync ? INITIAL_SYNC_WINDOW : HISTORY_PAGE_SIZE;
      const page = await this.store.listMessages(sessionId, pageLimit, cursor);
      if (page.length === 0) break;

      // Gather the inspectable rows for this page first so already-bridged
      // detection can use one batch message-ID query for the page.
      const rows: Array<{ message: Message; boundaryOrder: number }> = [];
      for (let i = page.length - 1; i >= 0; i--) {
        if (firstSync && inspected + rows.length >= INITIAL_SYNC_WINDOW) break;
        const message = page[i]!;
        const boundaryOrder = boundary ? compareMessageOrder(message, boundary) : 1;
        if (boundary && boundaryOrder < 0) break;
        rows.push({ message, boundaryOrder });
      }

      const candidates = rows
        .map((row) => row.message)
        .filter((message) => isNativeOpenCodeMessage(message));
      const existingIds =
        candidates.length > 0 && this.memoryEngine
          ? await this.memoryEngine.findThreadMessageIds(
              threadId,
              candidates.map((message) => bridgeMessageId(threadId, sessionId, message.id)),
            )
          : new Set<string>();

      let stop = false;
      for (const { message, boundaryOrder } of rows) {
        inspected += 1;
        if (firstSync) {
          oldestInspected = { createdAt: message.createdAt, id: message.id };
        }
        if (
          isNativeOpenCodeMessage(message) &&
          existingIds.has(bridgeMessageId(threadId, sessionId, message.id))
        ) {
          stop = true;
          break;
        }
        if (isNativeOpenCodeMessage(message)) {
          newestFirst.push(message);
        }
        if (firstSync && inspected >= INITIAL_SYNC_WINDOW) {
          stop = true;
          break;
        }
        if (boundary && boundaryOrder === 0) {
          stop = true;
          break;
        }
      }
      if (stop) break;

      const oldest = page[0]!;
      if (page.length < pageLimit) break;
      cursor = { beforeCreatedAt: oldest.createdAt, beforeId: oldest.id };
    }

    return {
      pending: newestFirst.reverse(),
      boundary: firstSync ? oldestInspected : boundary,
    };
  }

  private async syncOpenCodeMessages(
    sessionId: string,
    threadId: string,
    fromMode: InteractionMode,
    toMode: InteractionMode,
  ): Promise<number> {
    if (!this.memoryEngine) return 0;
    const syncState = await this.readBridgeSyncState(threadId);
    const firstSync = syncState === null;
    const { pending, boundary } = await this.collectPendingOpenCodeMessages(
      sessionId,
      threadId,
      { firstSync, boundary: syncState?.boundary ?? null },
    );

    // Persist the initialization boundary before attempting any note write so
    // a failed first write is recoverable even after history grows or the
    // process restarts. "Initialized" is therefore distinct from "has a
    // successfully written bridge note".
    if (firstSync) {
      await this.saveBridgeSyncState(threadId, {
        version: 1,
        initializedAt: new Date().toISOString(),
        boundary,
      });
    }

    let written = 0;
    let attempted = 0;
    let lastError: unknown;

    for (const message of pending) {
      attempted += 1;
      try {
        await this.memoryEngine.saveContextNote({
          id: bridgeMessageId(threadId, sessionId, message.id),
          sessionId,
          threadId,
          sourceMode: "code",
          kind: "code_context",
          content: `OpenCode code-mode context [${message.role}]:\n${message.content.slice(0, 300)}`,
          importance: 0.7,
          metadata: {
            matrixBridge: BRIDGE_METADATA_MARKER,
            sourceSessionId: sessionId,
            sourceMessageId: message.id,
            sourceRole: message.role,
          },
        });
        written += 1;
      } catch (error) {
        lastError = error;
        // Stop at the first failed write so we never advance the contiguous
        // per-source progress past an unwritten message. The next switch
        // retries because progress is derived from stored Mastra messages.
        break;
      }
    }

    if (attempted > 0 && written === 0) {
      // Do not silently report a successful first sync when nothing was
      // persisted; the persisted boundary guarantees the retry can recover.
      throw new Error(
        `MemoryBridge failed to persist initial OpenCode context for session ${sessionId}`,
        { cause: lastError },
      );
    }

    return written;
  }

  /**
   * Removes bridge notes whose source OpenCode transcript messages were deleted
   * by a truncation/rewind. Bridge note IDs are recomputed deterministically
   * from the removed source message IDs, so only those notes are passed to
   * Mastra's native delete interface; user-saved facts and long-term notes keep
   * their own IDs and remain intact.
   */
  async removeBridgedOpenCodeMemories(
    sessionId: string,
    removedMessages: readonly Pick<Message, "id" | "role" | "metadata">[],
  ): Promise<number> {
    if (!this.memoryEngine) return 0;
    const sourceMessageIds = [
      ...new Set(
        removedMessages
          .filter((message) => isNativeOpenCodeMessage(message))
          .map((message) => message.id)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      ),
    ];
    if (sourceMessageIds.length === 0) return 0;
    const threadId = await this.resolveThreadId(sessionId);
    const bridgeIds = sourceMessageIds.map((sourceMessageId) =>
      bridgeMessageId(threadId, sessionId, sourceMessageId),
    );
    return this.memoryEngine.deleteContextNotes(bridgeIds);
  }

  async getPromptContext(sessionId: string, targetMode: InteractionMode): Promise<string> {
    if (!this.memoryEngine) return "";
    const threadId = await this.resolveThreadId(sessionId);
    // For Chat mode, Mastra's native Memory already injects chat history,
    // working memory, and semantic recall — only surface Code-mode notes here.
    if (targetMode === "chat") {
      const codeMemories = await this.listCrossModeMemories("code", 6, threadId);
      if (codeMemories.length === 0) return "";
      return `[Shared Code-Mode Context]\n${this.formatMemoriesForPrompt(codeMemories)}`;
    }

    // For Code mode (OpenCode), surface Mastra's native Working Memory plus
    // recent Chat-mode context from THIS thread so coding sessions stay aligned
    // with user intent without leaking another session on the same resource.
    // Working Memory is explicitly configured resource-scoped (shared user
    // profile preferences) in memory-config.ts; recent conversation is thread-scoped.
    const [workingMemory, chatMemories] = await Promise.all([
      this.memoryEngine.memory
        .getWorkingMemory({
          threadId,
          resourceId: this.memoryEngine.resourceId,
        })
        .catch(() => null),
      this.listCrossModeMemories("chat", 6, threadId),
    ]);
    const sections: string[] = [];
    if (workingMemory?.trim()) {
      sections.push(`[Mastra Working Memory]\n${workingMemory.trim()}`);
    }
    if (chatMemories.length > 0) {
      sections.push(`[Recent Chat-Mode Context]\n${this.formatMemoriesForPrompt(chatMemories)}`);
    }
    return sections.join("\n\n");
  }

  /**
   * Reads recent cross-mode memories from `@mastra/memory` (`@mastra/pg` backed).
   * When a threadId is supplied, the read is constrained at query time with
   * native per-thread history (`Memory.recall({ threadId })`); resource-level
   * reads remain available only for the global memory panel. A failed or
   * missing-thread read fails closed instead of falling back to global history.
   */
  private async listCrossModeMemories(
    sourceMode: InteractionMode | undefined,
    limit = 8,
    threadId?: string,
  ): Promise<MemoryRecallHit[]> {
    if (!this.memoryEngine) return [];
    if (!threadId) {
      const recent = await this.memoryEngine
        .listRecentMessages({ limit: limit * 4 })
        .catch(() => []);
      return this.filterCrossModeMemories(recent, sourceMode, limit);
    }
    try {
      const recent = await this.memoryEngine.listThreadRecentMessages({
        threadId,
        limit: limit * 4,
      });
      return this.filterCrossModeMemories(recent, sourceMode, limit);
    } catch {
      // Thread-scoped query failure must never broaden into resource history.
      return [];
    }
  }

  private filterCrossModeMemories(
    recent: MemoryRecallHit[],
    sourceMode: InteractionMode | undefined,
    limit: number,
  ): MemoryRecallHit[] {
    const filtered = sourceMode
      ? recent.filter((m) => m.sourceMode === sourceMode)
      : recent.filter((m) => m.sourceMode === "chat" || m.sourceMode === "code");
    return filtered.slice(0, limit);
  }

  private formatMemoriesForPrompt(memories: MemoryRecallHit[]): string {
    return memories
      .map((entry) => `- (${entry.sourceMode}/${entry.kind}) ${entry.content}`)
      .join("\n");
  }
}
