import type { MastraDBMessage } from "@mastra/core/agent";
import type { StorageThreadType } from "@mastra/core/memory";
import { extractMastraMessageText } from "../mastra/adapters/message-adapter.ts";
import {
  DEFAULT_WORKING_MEMORY_THREAD_ID,
  type MemoryRecallHit,
  type MemoryThreadSummary,
} from "./memory-types.ts";

export { extractMastraMessageText } from "../mastra/adapters/message-adapter.ts";

/**
 * True when a Mastra message is a Matrix context note saved via
 * `saveContextNote` (e.g. `memory_save_fact`, workflow archive, mode-switch
 * digest) rather than a product UI user/assistant turn.
 */
export function isMemoryContextNote(message: MastraDBMessage): boolean {
  const content = message.content;
  if (!content || typeof content !== "object") return false;
  const metadata =
    "metadata" in content && content.metadata && typeof content.metadata === "object"
      ? (content.metadata as Record<string, unknown>)
      : undefined;
  return typeof metadata?.matrixKind === "string" && metadata.matrixKind.length > 0;
}

export function mapThreadToSummary(thread: StorageThreadType): MemoryThreadSummary {
  return {
    id: thread.id,
    resourceId: thread.resourceId,
    title: thread.title,
    createdAt:
      thread.createdAt instanceof Date ? thread.createdAt.toISOString() : String(thread.createdAt),
    updatedAt:
      thread.updatedAt instanceof Date ? thread.updatedAt.toISOString() : String(thread.updatedAt),
    metadata: thread.metadata,
  };
}

export function mapMastraMessageToRecallHit(msg: MastraDBMessage): MemoryRecallHit {
  const meta =
    msg.content &&
    typeof msg.content === "object" &&
    "metadata" in msg.content &&
    msg.content.metadata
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
    createdAt: msg.createdAt instanceof Date ? msg.createdAt.toISOString() : String(msg.createdAt),
  };
}
