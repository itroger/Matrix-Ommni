import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { ClientPlatform, Session, TranscriptPart } from "@matrix-agent/shared-types";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import { ensureAssistantParts } from "../../engines/assistant-parts.ts";
import { finalizeAndPersistAssistantTurn } from "../../mastra/adapters/message-adapter.ts";
import type { StructuredOutputUsage } from "../../mastra/context/turn-context.ts";

export interface PersistOpenCodeTurnParams {
  store: MatrixPostgresStore;
  bus: SSEEventBus;
  session: Session;
  platform: ClientPlatform;
  assistantMessageId: string;
  workspacePath: string;
  modelId: string;
  opencodeVersion?: string;
  result: {
    text: string;
    reasoning: string;
    parts: TranscriptPart[];
    authoritative: boolean;
    finish?: string;
    error?: { type: string; message: string };
    interrupted: boolean;
    usage?: StructuredOutputUsage;
  };
  extraMetadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

/**
 * Persists a finished native OpenCode command/skill turn into
 * `MatrixPostgresStore` and broadcasts `message.completed` through the same
 * unified finalizer used by Mastra turns.
 */
export async function persistAndCompleteOpenCodeMessage(
  params: PersistOpenCodeTurnParams,
): Promise<void> {
  const {
    store,
    bus,
    session,
    platform,
    assistantMessageId,
    workspacePath,
    modelId,
    opencodeVersion,
    result,
    extraMetadata,
    signal,
  } = params;

  if (signal?.aborted) return;

  const liveSnap = bus.getActiveStream(session.id);
  const fullText =
    result.text.trim().length > 0
      ? result.text
      : result.authoritative
        ? ""
        : (liveSnap?.content ?? "");

  const provisionalParts = ensureAssistantParts({
    id: assistantMessageId,
    parts: result.parts.length > 0 ? result.parts : (liveSnap?.parts ?? []),
    content: fullText,
    reasoning: result.reasoning || liveSnap?.reasoning || "",
    tools: liveSnap?.tools ?? [],
  });
  const hasTextPart = provisionalParts.some((part) => part.kind === "text");

  await finalizeAndPersistAssistantTurn({
    store,
    bus,
    sessionId: session.id,
    mode: "code",
    platform,
    assistantMessageId,
    engine: "opencode",
    modelId,
    content: fullText,
    reasoning: result.reasoning,
    overrideParts: result.parts,
    usage: result.usage,
    forcePersist: Boolean(result.error),
    signal,
    extraMetadata: {
      workspacePath,
      opencodeServerUsed: true,
      opencodeVersion: opencodeVersion ?? "2.x",
      ...(extraMetadata ?? {}),
      ...(result.finish ? { finish: result.finish } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.interrupted ? { interrupted: true } : {}),
      ...(!hasTextPart && !result.error && !result.interrupted && provisionalParts.length
        ? { noText: true }
        : {}),
    },
    extraCompletedPayload: {
      ...(result.finish ? { finish: result.finish } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.interrupted ? { interrupted: true } : {}),
    },
  });
}
