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

  private async listBridgedSourceMessageIds(threadId: string): Promise<Set<string>> {
    if (!this.memoryEngine) return new Set();
    const messages = await this.memoryEngine.listThreadMessages(threadId);
    const ids = new Set<string>();
    for (const message of messages) {
      if (
        message.metadata.matrixBridge === BRIDGE_METADATA_MARKER &&
        typeof message.metadata.sourceMessageId === "string" &&
        message.metadata.sourceMessageId.length > 0
      ) {
        ids.add(message.metadata.sourceMessageId);
      }
    }
    return ids;
  }

  /**
   * Reads Matrix transcript pages newest-to-oldest and returns unbridged native
   * OpenCode messages in chronological order. On first sync only the latest
   * `INITIAL_SYNC_WINDOW` transcript rows are inspected; later syncs paginate
   * back until the first already-bridged source message.
   */
  private async collectPendingOpenCodeMessages(
    sessionId: string,
    bridgedSourceIds: Set<string>,
  ): Promise<Message[]> {
    const firstSync = bridgedSourceIds.size === 0;
    const newestFirst: Message[] = [];
    let cursor: { beforeCreatedAt?: string; beforeId?: string } | undefined;
    let scanned = 0;

    for (let pageIndex = 0; pageIndex < MAX_HISTORY_PAGES; pageIndex++) {
      if (firstSync && scanned >= INITIAL_SYNC_WINDOW) break;
      const pageLimit = firstSync ? INITIAL_SYNC_WINDOW : HISTORY_PAGE_SIZE;
      const page = await this.store.listMessages(sessionId, pageLimit, cursor);
      if (page.length === 0) break;

      let stop = false;
      for (let i = page.length - 1; i >= 0; i--) {
        if (firstSync && scanned >= INITIAL_SYNC_WINDOW) {
          stop = true;
          break;
        }
        const message = page[i]!;
        scanned += 1;
        if (bridgedSourceIds.has(message.id)) {
          stop = true;
          break;
        }
        if (isNativeOpenCodeMessage(message)) {
          newestFirst.push(message);
        }
      }
      if (stop) break;

      const oldest = page[0]!;
      if (page.length < pageLimit) break;
      cursor = { beforeCreatedAt: oldest.createdAt, beforeId: oldest.id };
    }

    return newestFirst.reverse();
  }

  private async syncOpenCodeMessages(
    sessionId: string,
    threadId: string,
    fromMode: InteractionMode,
    toMode: InteractionMode,
  ): Promise<number> {
    if (!this.memoryEngine) return 0;
    const bridgedSourceIds = await this.listBridgedSourceMessageIds(threadId);
    const pending = await this.collectPendingOpenCodeMessages(sessionId, bridgedSourceIds);
    let written = 0;

    for (const message of pending) {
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
      } catch {
        // Stop at the first failed write so we never advance the contiguous
        // per-source progress past an unwritten message. The next switch
        // retries because progress is derived from stored Mastra messages.
        break;
      }
    }

    return written;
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
