import type {
  ActiveStreamSnapshot,
  ChatAttachment,
  ClientPlatform,
  CodeDiffPayload,
  EngineKind,
  InteractionMode,
  Message,
  ModelTier,
  PromptContext,
  RunPhase,
  TranscriptPart,
  TurnMode,
} from "@matrix-agent/shared-types";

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
 * Complete client-side snapshot of a send request that failed to be accepted.
 * Retrying a failed user message replays this exact payload (content,
 * attachments, prompt context, model selection and modes) with the original
 * idempotency key instead of reading the current composer state.
 */
export interface FailedRequestSnapshot {
  mode: InteractionMode;
  turnMode: TurnMode;
  content: string;
  platform: ClientPlatform;
  modelTier?: ModelTier;
  localModelId?: string;
  cloudModelId?: string;
  context?: PromptContext;
  attachments?: ChatAttachment[];
}

/**
 * A rendered transcript turn (user / assistant / system) with the ordered
 * parts, diffs and stream metadata needed by both the Web workbench and the
 * CLI TUI.
 */
export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  mode: InteractionMode;
  engine?: EngineKind;
  modelId?: string;
  content: string;
  /** Attachments uploaded with a user message (images render inline). */
  attachments?: ChatAttachment[];
  /** Authoritative ordered parts; the only assistant output state. */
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
  /** Server-reported phase of an in-flight turn (thinking / answering / tool_running). */
  phase?: RunPhase;
  /** Start timestamp of the current phase, for live elapsed labels. */
  phaseStartedAt?: string;
  /** Running tool identity while phase === "tool_running". */
  activeToolCallId?: string;
  activeToolName?: string;
  /** True when the client failed to deliver this optimistic user message. */
  failed?: boolean;
  /** Exact request payload captured for a failed send, reused on retry. */
  failedRequest?: FailedRequestSnapshot;
  finish?: string;
  interrupted?: boolean;
  createdAt: string;
  startedAtMs?: number;
  completedAtMs?: number;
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
    .filter((part): part is Extract<TranscriptPart, { kind: "tool" }> => part.kind === "tool")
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
      (part): part is Extract<TranscriptPart, { kind: "reasoning" }> => part.kind === "reasoning",
    )
    .map((part) => part.text)
    .join("\n\n");
}

export function textFromParts(parts: TranscriptPart[]): string {
  return parts
    .filter((part): part is Extract<TranscriptPart, { kind: "text" }> => part.kind === "text")
    .map((part) => part.text)
    .join("\n\n");
}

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
): number {
  if (!messageId) return -1;
  return entries.findIndex((entry) => entry.id === messageId);
}

/** Apply a local stop before SSE acknowledgement. Abort also drops unpersisted queued turns. */
export function interruptTranscript(
  entries: readonly TranscriptEntry[],
  completedAtMs: number,
): TranscriptEntry[] {
  return entries
    .filter((entry) => !(entry.role === "user" && entry.pending))
    .map((entry) => {
      if (!entry.streaming) return entry;
      return {
        ...entry,
        streaming: false,
        interrupted: true,
        completedAtMs,
        parts: finalizeRunningParts(entry.parts, "用户已中断，未收到工具结果", completedAtMs),
      };
    });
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
    if (entry.pending || entry.failed) return false;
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
    parts: [],
    diffs: [],
    streaming: false,
    pending: true,
    turnMessageId: turn.messageId,
    createdAt: turn.enqueuedAt,
  }));
}

/**
 * Maps persisted server messages into renderable transcript entries.
 *
 * Assistant output always arrives as ordered `metadata.parts`; there is no
 * flattened tools/reasoning fallback here.
 */
export function mapPersistedMessages(messages: Message[]): TranscriptEntry[] {
  return messages.map((m) => {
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

    const parts =
      m.role === "assistant" && Array.isArray(m.metadata?.parts)
        ? (m.metadata.parts as TranscriptPart[])
        : [];

    // User-message attachments persisted by the turn queue (passthrough
    // metadata key); surfaced so the transcript can render them after a
    // refresh or reconnect.
    const metadataRecord = m.metadata as Record<string, unknown> | undefined;
    const rawAttachments = Array.isArray(metadataRecord?.attachments)
      ? (metadataRecord.attachments as ChatAttachment[])
      : [];

    return {
      id: m.id,
      role: m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant",
      mode: m.mode,
      engine:
        (m.metadata?.engine as EngineKind | undefined) ??
        (m.mode === "code" ? "opencode" : "mastra"),
      modelId: m.metadata?.modelId as string | undefined,
      content: m.content,
      ...(rawAttachments.length > 0 ? { attachments: rawAttachments } : {}),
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
  return {
    id: activeStream.messageId,
    role: "assistant",
    mode: activeStream.mode ?? (activeStream.engine === "opencode" ? "code" : "chat"),
    engine: activeStream.engine,
    modelId: activeStream.modelId,
    content: activeStream.content,
    parts: activeStream.parts,
    diffs: activeStream.diffs,
    streaming: true,
    ...(activeStream.phase ? { phase: activeStream.phase } : {}),
    ...(activeStream.phaseStartedAt ? { phaseStartedAt: activeStream.phaseStartedAt } : {}),
    ...(activeStream.activeToolCallId ? { activeToolCallId: activeStream.activeToolCallId } : {}),
    ...(activeStream.activeToolName ? { activeToolName: activeStream.activeToolName } : {}),
    createdAt: activeStream.startedAt,
    startedAtMs,
  };
}
