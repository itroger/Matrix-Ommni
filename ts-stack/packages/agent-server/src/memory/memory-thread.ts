import type { StorageThreadType } from "@mastra/core/memory";
import type { Session } from "@matrix-agent/shared-types";
import { DEFAULT_WORKING_MEMORY_THREAD_ID } from "./memory-types.ts";

/**
 * Single source of truth for mapping a Matrix session to its Mastra thread.
 * Both Chat and Code Agents receive this threadId through the shared
 * `getMemoryCallOptions(session)` helper, so ordinary mode switches reuse the
 * same native `@mastra/memory` conversation.
 */
export function resolveMastraThreadId(
  session: Pick<Session, "id"> & { mastraThreadId?: string | null },
): string {
  return session.mastraThreadId || session.id;
}

/** Builds the canonical thread row shared by session creation and bridge metadata. */
export function buildMatrixThreadRecord(input: {
  threadId: string;
  resourceId: string;
  title?: string;
  metadata?: Record<string, unknown>;
}): StorageThreadType {
  const now = new Date();
  return {
    id: input.threadId,
    resourceId: input.resourceId,
    title:
      input.title ??
      (input.threadId === DEFAULT_WORKING_MEMORY_THREAD_ID
        ? "Working Memory Profile"
        : "Matrix Session"),
    createdAt: now,
    updatedAt: now,
    metadata: { source: "matrix-agent", ...(input.metadata ?? {}) },
  };
}
