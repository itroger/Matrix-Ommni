import type { InteractionMode } from "@matrix-agent/shared-types";
import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import { isNativeOpenCodeMessage } from "../engines/opencode-session-sync.ts";
import type { MatrixMemoryEngine, MemoryRecallHit } from "../memory/mastra-memory.ts";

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
  ): Promise<{ bridgedContext: string; entriesSynced: number }> {
    if (fromMode === "code" && this.memoryEngine) {
      const recentMessages = await this.store.listMessages(sessionId, 12);
      const externalOpenCodeMessages = recentMessages.filter(isNativeOpenCodeMessage);
      if (externalOpenCodeMessages.length > 0) {
        const digest = externalOpenCodeMessages
          .slice(-6)
          .map((m) => `[${m.role}] ${m.content.slice(0, 300)}`)
          .join("\n");
        const session = await (this.store.getSession?.(sessionId) ?? Promise.resolve(null)).catch(
          () => null,
        );
        const threadId = session?.mastraThreadId || sessionId;

        await this.memoryEngine
          .saveContextNote({
            sessionId,
            threadId,
            sourceMode: "code",
            kind: "code_context",
            content: `Mode switch digest (code -> ${toMode}):\n${digest}`,
            importance: 0.7,
            metadata: { fromMode, toMode, messageCount: externalOpenCodeMessages.length },
          })
          .catch(() => {});
      }
    }

    const crossModeMemories = await this.listCrossModeMemories(fromMode, 6);

    this.bus.emit(sessionId, "memory.synced", {
      fromMode,
      toMode,
      entriesSynced: crossModeMemories.length,
    });

    return {
      bridgedContext: this.formatMemoriesForPrompt(crossModeMemories),
      entriesSynced: crossModeMemories.length,
    };
  }

  async getPromptContext(sessionId: string, targetMode: InteractionMode): Promise<string> {
    if (!this.memoryEngine) return "";
    // For Chat mode, Mastra's native Memory already injects chat history,
    // working memory, and semantic recall — only surface Code-mode notes here.
    if (targetMode === "chat") {
      const codeMemories = await this.listCrossModeMemories("code", 6);
      if (codeMemories.length === 0) return "";
      return `[Shared Code-Mode Context]\n${this.formatMemoriesForPrompt(codeMemories)}`;
    }

    // For Code mode (OpenCode), surface Mastra's native Working Memory plus
    // recent Chat-mode context so coding sessions stay aligned with user intent.
    const [workingMemory, chatMemories] = await Promise.all([
      this.memoryEngine.memory
        .getWorkingMemory({
          threadId: sessionId,
          resourceId: this.memoryEngine.resourceId,
        })
        .catch(() => null),
      this.listCrossModeMemories("chat", 6),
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
   * When no engine is wired (e.g. degraded boot) the bridge degrades to a no-op
   * instead of falling back to a legacy memory table.
   */
  private async listCrossModeMemories(
    sourceMode?: InteractionMode,
    limit = 8,
  ): Promise<MemoryRecallHit[]> {
    if (!this.memoryEngine) return [];
    const recent = await this.memoryEngine.listRecentMessages({ limit: limit * 4 }).catch(() => []);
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
