import type { InteractionMode } from "@matrix-agent/shared-types";
import type { MemoryEntry, PgVectorStore } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../bus/sse-bus.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";

/**
 * Bidirectional Memory Bridge between Chat Mode (Mastra) and Code Mode (OpenCode V2).
 *
 * - Chat -> Code: surfaces user preferences, architectural decisions, and personal context
 *   captured in Mastra so OpenCode V2 stays aligned with user intent.
 * - Code -> Chat: distills workspace edits, build outcomes, and coding milestones into
 *   `@mastra/memory` long-term memory so Chat Mode can answer follow-ups seamlessly.
 */
export class MemoryBridge {
  private readonly store: PgVectorStore;
  private readonly bus: SSEEventBus;
  private readonly memoryEngine?: MatrixMemoryEngine;

  constructor(store: PgVectorStore, bus: SSEEventBus, memoryEngine?: MatrixMemoryEngine) {
    this.store = store;
    this.bus = bus;
    this.memoryEngine = memoryEngine;
  }

  /**
   * Synchronizes recent context when switching a session between `chat` and `code`.
   */
  async syncOnModeSwitch(
    sessionId: string,
    fromMode: InteractionMode,
    toMode: InteractionMode,
  ): Promise<{ bridgedContext: string; entriesSynced: number }> {
    const recentMessages = await this.store.listMessages(sessionId, 12);
    const modeMessages = recentMessages.filter((m) => m.mode === fromMode);

    if (modeMessages.length > 0) {
      const digest = modeMessages
        .slice(-6)
        .map((m) => `[${m.role}] ${m.content.slice(0, 300)}`)
        .join("\n");

      if (this.memoryEngine) {
        await this.memoryEngine
          .saveContextNote({
            sessionId,
            sourceMode: fromMode,
            kind: fromMode === "code" ? "code_context" : "summary",
            content: `Mode switch digest (${fromMode} -> ${toMode}):\n${digest}`,
            importance: 0.7,
            metadata: { fromMode, toMode, messageCount: modeMessages.length },
          })
          .catch(() => {});
      } else {
        await this.store.saveMemory({
          sessionId,
          sourceMode: fromMode,
          kind: fromMode === "code" ? "code_context" : "summary",
          content: `Mode switch digest (${fromMode} -> ${toMode}):\n${digest}`,
          importance: 0.7,
          metadata: { fromMode, toMode, messageCount: modeMessages.length },
        });
      }
    }

    const crossModeMemories = await this.store.listRecentMemories({
      sessionId,
      sourceMode: fromMode,
      limit: 6,
    });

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
    const memories = await this.store.listRecentMemories({
      sessionId,
      limit: 8,
    });
    if (memories.length === 0) return "";
    return `[Shared Cross-Mode Memory for ${targetMode.toUpperCase()} Mode]\n${this.formatMemoriesForPrompt(memories)}`;
  }

  private formatMemoriesForPrompt(memories: MemoryEntry[]): string {
    return memories
      .map((entry) => `- (${entry.sourceMode}/${entry.kind}) ${entry.content}`)
      .join("\n");
  }
}
