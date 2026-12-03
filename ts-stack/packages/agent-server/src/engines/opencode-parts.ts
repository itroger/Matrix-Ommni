import type {
  OpenCodeClient,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";
import type { TranscriptPart } from "@matrix-agent/shared-types";

export interface ReconciledTurn {
  /** Ordered parts from OpenCode's authoritative assistant messages. */
  parts: TranscriptPart[];
  /** Flattened text projection (parts of kind "text"). */
  text: string;
  /** Flattened reasoning projection (parts of kind "reasoning"). */
  reasoning: string;
  usage?: { promptTokens: number; completionTokens: number };
  finish?: string;
  error?: { type: string; message: string };
  interrupted: boolean;
  /** User message that started this turn (used to scope `session.diff`). */
  turnUserMessageId?: string;
  /**
   * True when OpenCode was queried successfully and the parts are authoritative.
   * False means callers should fall back to their live event accumulators.
   */
  authoritative: boolean;
}

function flattenToolContent(content: unknown): unknown {
  if (!Array.isArray(content) || content.length === 0) return undefined;

  const text = content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      if ("type" in part && part.type === "file") {
        const uri = (part as { uri?: unknown }).uri;
        return typeof uri === "string" ? `[file] ${uri}` : "[file]";
      }
      const value = (part as { text?: unknown }).text;
      return typeof value === "string" ? value : "";
    })
    .filter(Boolean)
    .join("\n");

  if (text) return text;
  return content.length === 1 ? content[0] : content;
}

function toToolPart(part: SessionMessageAssistantTool): TranscriptPart {
  const state = part.state;
  const args =
    state.status === "streaming"
      ? {}
      : (((state.input as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>);

  const status =
    state.status === "completed" ? "success" : state.status === "error" ? "error" : "running";

  let result: unknown;
  if (state.status === "completed") {
    result = flattenToolContent(state.content);
  } else if (state.status === "error") {
    result =
      flattenToolContent(state.content) ??
      (state.error?.message
        ? { type: state.error.type, message: state.error.message }
        : state.error);
  }

  return {
    kind: "tool",
    partId: part.id,
    callId: part.id,
    toolName: part.name || "tool",
    args,
    status,
    ...(result !== undefined ? { result } : {}),
    startedAt: new Date(part.time.ran ?? part.time.created).toISOString(),
    ...(part.time.completed
      ? { completedAt: new Date(part.time.completed).toISOString() }
      : {}),
  };
}

/** Maps a single OpenCode assistant message into ordered transcript parts. */
export function assistantToParts(message: SessionMessageAssistant): TranscriptPart[] {
  const parts: TranscriptPart[] = [];

  message.content.forEach((part, index) => {
    const partId = `${message.id}:${index}`;
    if (part.type === "text") {
      if (part.text) parts.push({ kind: "text", partId, text: part.text });
    } else if (part.type === "reasoning") {
      if (part.text) parts.push({ kind: "reasoning", partId, text: part.text });
    } else if (part.type === "tool") {
      parts.push(toToolPart(part));
    }
  });

  return parts;
}

/**
 * Reads the authoritative assistant messages for a turn from OpenCode and maps
 * them into ordered parts. Falls back to individual `message.get` calls when
 * `session.context` is unavailable (e.g. after compaction).
 */
export async function reconcileTurn(input: {
  client: OpenCodeClient;
  sessionID: string;
  assistantMessageIds: Set<string>;
  turnStartedAt: number;
}): Promise<ReconciledTurn> {
  const { client, sessionID, assistantMessageIds, turnStartedAt } = input;

  let messages: SessionMessageInfo[] | null = null;
  try {
    messages = await client.session.context({ sessionID });
  } catch {
    messages = null;
  }

  if (!messages) {
    const fetched: SessionMessageInfo[] = [];
    for (const messageID of assistantMessageIds) {
      try {
        fetched.push(await client.session.message.get({ sessionID, messageID }));
      } catch {
        // Best-effort: a deleted/compacted message simply cannot be reconciled.
      }
    }
    messages = fetched.length > 0 ? fetched : null;
  }

  if (!messages) {
    return {
      parts: [],
      text: "",
      reasoning: "",
      interrupted: false,
      authoritative: false,
    };
  }

  const assistants = messages
    .filter((message): message is SessionMessageAssistant => message.type === "assistant")
    .filter(
      (message) =>
        assistantMessageIds.has(message.id) || message.time.created >= turnStartedAt,
    )
    .filter((message) => message.time.created <= Date.now() + 5_000)
    .sort((a, b) => a.time.created - b.time.created);

  const parts = assistants.flatMap(assistantToParts);
  const text = parts
    .filter((part): part is Extract<TranscriptPart, { kind: "text" }> => part.kind === "text")
    .map((part) => part.text)
    .join("\n\n");
  const reasoning = parts
    .filter(
      (part): part is Extract<TranscriptPart, { kind: "reasoning" }> => part.kind === "reasoning",
    )
    .map((part) => part.text)
    .join("\n\n");

  let promptTokens = 0;
  let completionTokens = 0;
  for (const message of assistants) {
    if (!message.tokens) continue;
    promptTokens +=
      message.tokens.input + message.tokens.cache.read + message.tokens.cache.write;
    completionTokens += message.tokens.output + message.tokens.reasoning;
  }

  const last = assistants.at(-1);
  const lastError = last?.error;
  const interrupted = lastError?.type === "aborted";
  const error =
    lastError && !interrupted
      ? {
          type: lastError.type || "error",
          message: lastError.message || "OpenCode turn failed",
        }
      : undefined;

  const userMessages = messages.filter(
    (message): message is SessionMessageUser => message.type === "user",
  );
  const turnUser =
    userMessages.find((message) => message.time.created >= turnStartedAt) ??
    userMessages.at(-1);

  return {
    parts,
    text,
    reasoning,
    ...(promptTokens > 0 || completionTokens > 0
      ? { usage: { promptTokens, completionTokens } }
      : {}),
    ...(last?.finish ? { finish: last.finish } : {}),
    ...(error ? { error } : {}),
    interrupted,
    ...(turnUser ? { turnUserMessageId: turnUser.id } : {}),
    authoritative: assistants.length > 0,
  };
}
