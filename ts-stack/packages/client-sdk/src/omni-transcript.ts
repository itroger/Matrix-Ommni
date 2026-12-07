import type {
  ChatAttachment,
  CodeDiffPayload,
  EngineKind,
  InteractionMode,
  Message,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import type { ActiveStreamSnapshot } from "./index.ts";

/**
 * A single tool invocation attached to a transcript entry, normalized across
 * engines (OpenCode parts, Mastra tools, persisted metadata).
 */
export interface ToolCallItem {
  callId: string;
  engine: EngineKind;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "success" | "error";
  result?: unknown;
  startedAtMs?: number;
  completedAtMs?: number;
}

/**
 * A rendered transcript turn (user / assistant / system) with the parts,
 * tools, diffs and stream metadata needed by both the Web workbench and the
 * CLI TUI.
 */
export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  mode: InteractionMode;
  engine?: EngineKind;
  modelId?: string;
  content: string;
  reasoning?: string;
  /** Attachments uploaded with a user message (images render inline). */
  attachments?: ChatAttachment[];
  tools: ToolCallItem[];
  /** Authoritative ordered parts from OpenCode; rendering prefers these once complete. */
  parts: TranscriptPart[];
  diffs: CodeDiffPayload[];
  streaming: boolean;
  /**
   * True while the entry has no backing DB row yet (optimistic user bubble for
   * a turn accepted via HTTP 202 but still queued behind the active turn).
   * Excluded from truncate `deleteCount` and removed on `turn.queue.cleared`.
   */
  pending?: boolean;
  /** Assistant-message id reserved for this turn (echoed by the 202 response). */
  turnMessageId?: string;
  usage?: { promptTokens: number; completionTokens: number };
  error?: string;
  finish?: string;
  interrupted?: boolean;
  createdAt: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

/**
 * Blank/placeholder tokens must never reach the Authorization header.
 */
export function normalizeAuthToken(raw?: string): string | undefined {
  const token = raw?.trim();
  return token && token !== PLACEHOLDER_AUTH_TOKEN ? token : undefined;
}

/**
 * Keeps only the newest diff per file path, preserving input order.
 */
export function dedupeDiffs(diffs: CodeDiffPayload[]): CodeDiffPayload[] {
  const seen = new Set<string>();
  const result: CodeDiffPayload[] = [];
  for (const diff of diffs) {
    if (seen.has(diff.filePath)) continue;
    seen.add(diff.filePath);
    result.push(diff);
  }
  return result;
}

export function toolsFromParts(parts: TranscriptPart[]): ToolCallItem[] {
  return parts
    .filter(
      (part): part is Extract<TranscriptPart, { kind: "tool" }> => part.kind === "tool",
    )
    .map((part) => ({
      callId: part.callId,
      engine: "opencode" as const,
      toolName: part.toolName,
      args: part.args,
      status: part.status,
      ...(part.result !== undefined ? { result: part.result } : {}),
      startedAtMs: Date.parse(part.startedAt) || undefined,
      completedAtMs: part.completedAt ? Date.parse(part.completedAt) || undefined : undefined,
    }));
}

export function upsertPart(parts: TranscriptPart[], part: TranscriptPart): TranscriptPart[] {
  const index = parts.findIndex((item) => item.partId === part.partId);
  if (index === -1) return [...parts, part];
  const next = parts.slice();
  next[index] = part;
  return next;
}

export function appendPartDelta(
  parts: TranscriptPart[],
  partId: string,
  kind: "text" | "reasoning",
  delta: string,
): TranscriptPart[] {
  const index = parts.findIndex((item) => item.partId === partId);
  if (index === -1) {
    return [...parts, { kind, partId, text: delta }];
  }
  const part = parts[index];
  if (!part || part.kind !== kind) return parts;
  const next = parts.slice();
  next[index] = { ...part, text: part.text + delta };
  return next;
}

export function reasoningFromParts(parts: TranscriptPart[]): string {
  return parts
    .filter(
      (part): part is Extract<TranscriptPart, { kind: "reasoning" }> =>
        part.kind === "reasoning",
    )
    .map((part) => part.text)
    .join("\n\n");
}

/**
 * Older messages (and in-flight streams) only have flattened content/tools.
 * Rebuild a parts array in the historical display order so rendering can use
 * one code path; authoritative `metadata.parts` always wins when present.
 */
export function legacyParts(input: {
  id: string;
  content: string;
  reasoning?: string;
  tools: ToolCallItem[];
}): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  if (input.reasoning) {
    parts.push({
      kind: "reasoning",
      partId: `${input.id}:reasoning`,
      text: input.reasoning,
    });
  }
  for (const tool of input.tools) {
    parts.push({
      kind: "tool",
      partId: tool.callId,
      callId: tool.callId,
      toolName: tool.toolName,
      args: tool.args,
      status: tool.status,
      ...(tool.result !== undefined ? { result: tool.result } : {}),
      startedAt: new Date(tool.startedAtMs ?? Date.now()).toISOString(),
      ...(tool.completedAtMs
        ? { completedAt: new Date(tool.completedAtMs).toISOString() }
        : {}),
    });
  }
  if (input.content) {
    parts.push({
      kind: "text",
      partId: `${input.id}:content`,
      text: input.content,
    });
  }
  return parts;
}

/** Alias kept for CLI call sites that historically used this name. */
export const partsFromLegacy = legacyParts;

/**
 * Resolves the assistant entry for a stream event. New servers include the
 * `messageId`; older persisted/forwarded events fall back to the last
 * assistant entry for compatibility.
 *
 * When `fallbackOnUnmatched` is set (CLI behavior), a diff carrying a
 * messageId that is not in the transcript still attaches to the last
 * assistant entry; otherwise (Web behavior) it creates a new entry.
 */
export function assistantEntryIndex(
  entries: TranscriptEntry[],
  messageId: string | undefined,
  fallbackOnUnmatched = false,
): number {
  if (messageId) {
    const index = entries.findIndex((entry) => entry.id === messageId);
    if (index !== -1) return index;
    if (!fallbackOnUnmatched) return -1;
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.role === "assistant") return i;
  }
  return -1;
}

/**
 * Marks still-running tool items as errored once a turn is over.
 */
export function finalizeRunningTools(
  tools: ToolCallItem[],
  reason: string,
  completedAtMs = Date.now(),
): ToolCallItem[] {
  return tools.map((tool) =>
    tool.status === "running"
      ? { ...tool, status: "error", result: tool.result ?? reason, completedAtMs }
      : tool,
  );
}

export function finalizeRunningParts(
  parts: TranscriptPart[],
  reason: string,
  completedAtMs = Date.now(),
): TranscriptPart[] {
  const completedAt = new Date(completedAtMs).toISOString();
  return parts.map((part) =>
    part.kind === "tool" && part.status === "running"
      ? {
          ...part,
          status: "error" as const,
          result: part.result ?? reason,
          completedAt,
        }
      : part,
  );
}

/**
 * Counts the persisted DB message rows represented by a slice of transcript
 * entries, for computing a truncate `deleteCount` (rows removed from the end).
 *
 * Rows the server persists are exactly one `user` row per accepted prompt and
 * one `assistant` row per finalized turn (error rounds included). The following
 * transcript entries have NO backing row and must not be counted:
 * - entries still `streaming` (the truncate-owned stop discards partial output),
 * - locally synthesized placeholders (`err-*`, `diff-*`),
 * - `system` notices (mode-switch banners are client-only).
 */
export function countPersistedMessageRows(entries: TranscriptEntry[]): number {
  return entries.filter((entry) => {
    if (entry.streaming) return false;
    if (entry.pending) return false;
    if (entry.role !== "user" && entry.role !== "assistant") return false;
    if (entry.id.startsWith("err-") || entry.id.startsWith("diff-")) return false;
    return true;
  }).length;
}

/**
 * Rebuilds optimistic user bubbles for turns that were accepted (HTTP 202) but
 * are still queued behind the active turn, from a session snapshot's
 * `queuedTurns`. Their user messages are not persisted yet, so the entries are
 * marked `pending` and reconciled by `turn.started` / `turn.queue.cleared`.
 */
export function queuedTurnsToTranscriptEntries(
  queuedTurns: Array<{
    messageId: string;
    content: string;
    enqueuedAt: string;
  }>,
  mode: InteractionMode,
): TranscriptEntry[] {
  return queuedTurns.map((turn) => ({
    id: `queued-${turn.messageId}`,
    role: "user" as const,
    mode,
    content: turn.content,
    tools: [],
    parts: [],
    diffs: [],
    streaming: false,
    pending: true,
    turnMessageId: turn.messageId,
    createdAt: turn.enqueuedAt,
  }));
}

/**
 * Maps persisted server messages into renderable transcript entries,
 * preferring authoritative `metadata.parts` over the flattened projection.
 */
export function mapPersistedMessages(messages: Message[]): TranscriptEntry[] {
  return messages.map((m) => {
    const rawTools = Array.isArray(m.metadata?.tools)
      ? (m.metadata.tools as Array<Record<string, unknown>>)
      : [];
    const mappedTools: ToolCallItem[] = rawTools.map((t) => ({
      callId: String(t.callId ?? crypto.randomUUID()),
      engine: (t.engine as EngineKind) ?? (m.mode === "code" ? "opencode" : "mastra"),
      toolName: String(t.toolName ?? "tool"),
      args: (t.args as Record<string, unknown>) ?? {},
      status:
        t.status === "error" ? "error" : t.status === "running" ? "running" : "success",
      result: t.result,
      startedAtMs: typeof t.startedAt === "string" ? Date.parse(t.startedAt) || undefined : undefined,
      completedAtMs:
        typeof t.completedAt === "string" ? Date.parse(t.completedAt) || undefined : undefined,
    }));

    const rawDiffs = Array.isArray(m.metadata?.diffs)
      ? (m.metadata.diffs as CodeDiffPayload[])
      : [];

    const rawUsage = m.metadata?.usage as
      | { promptTokens?: number; completionTokens?: number }
      | undefined;
    const usage =
      rawUsage &&
      typeof rawUsage.promptTokens === "number" &&
      typeof rawUsage.completionTokens === "number"
        ? {
            promptTokens: rawUsage.promptTokens,
            completionTokens: rawUsage.completionTokens,
          }
        : undefined;

    const storedParts = Array.isArray(m.metadata?.parts)
      ? (m.metadata.parts as TranscriptPart[])
      : [];

    // User-message attachments persisted by the turn queue (passthrough
    // metadata key); surfaced so the transcript can render them after a
    // refresh or reconnect.
    const metadataRecord = m.metadata as Record<string, unknown> | undefined;
    const rawAttachments = Array.isArray(metadataRecord?.attachments)
      ? (metadataRecord.attachments as ChatAttachment[])
      : [];

    const parts =
      m.role === "assistant"
        ? storedParts.length > 0
          ? storedParts
          : legacyParts({
              id: m.id,
              content: m.content,
              reasoning:
                typeof m.metadata?.reasoning === "string" ? m.metadata.reasoning : undefined,
              tools: mappedTools,
            })
        : [];
    const reasoning =
      typeof m.metadata?.reasoning === "string"
        ? m.metadata.reasoning
        : reasoningFromParts(parts) || undefined;

    return {
      id: m.id,
      role: m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant",
      mode: m.mode,
      engine: (m.metadata?.engine as EngineKind | undefined) ?? (m.mode === "code" ? "opencode" : "mastra"),
      modelId: m.metadata?.modelId as string | undefined,
      content: m.content,
      reasoning,
      ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
      tools: storedParts.length > 0 ? toolsFromParts(parts) : mappedTools,
      parts,
      diffs: rawDiffs,
      usage,
      streaming: false,
      ...(typeof m.metadata?.finish === "string" ? { finish: m.metadata.finish } : {}),
      ...(m.metadata?.interrupted === true ? { interrupted: true } : {}),
      ...(typeof m.metadata?.error === "object" && m.metadata.error
        ? { error: String((m.metadata.error as { message?: unknown }).message ?? "") }
        : {}),
      createdAt: m.createdAt,
    };
  });
}

/**
 * Rebuilds an in-flight assistant entry from a session snapshot's
 * `activeStream`, so a reconnecting client can resume rendering seamlessly.
 */
export function activeStreamToTranscriptEntry(activeStream: ActiveStreamSnapshot): TranscriptEntry {
  const startedAtMs = Date.parse(activeStream.startedAt) || Date.now();
  const tools: ToolCallItem[] = activeStream.tools.map((t) => ({
    callId: t.callId,
    engine: t.engine,
    toolName: t.toolName,
    args: t.args,
    status: t.status,
    result: t.result,
    startedAtMs: Date.parse(t.startedAt) || startedAtMs,
    completedAtMs: t.completedAt ? Date.parse(t.completedAt) : undefined,
  }));
  return {
    id: activeStream.messageId,
    role: "assistant",
    mode: activeStream.engine === "opencode" ? "code" : "chat",
    engine: activeStream.engine,
    modelId: activeStream.modelId,
    content: activeStream.content,
    reasoning: activeStream.reasoning,
    tools,
    parts:
      activeStream.parts && activeStream.parts.length > 0
        ? activeStream.parts
        : legacyParts({
            id: activeStream.messageId,
            content: activeStream.content,
            reasoning: activeStream.reasoning,
            tools,
          }),
    diffs: activeStream.diffs,
    streaming: true,
    createdAt: activeStream.startedAt,
    startedAtMs,
  };
}
