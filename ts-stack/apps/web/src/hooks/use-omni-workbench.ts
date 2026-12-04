"use client";

import {
  type ConnectionState,
  type HealthStatus,
  type MCPToolSummary,
  OmniClient,
  type WorkspaceListResponse,
} from "@matrix-agent/client-sdk";
import type {
  ApprovalDecision,
  ApprovalRequest,
  ChatAttachment,
  CodeDiffPayload,
  EngineKind,
  FormRequest,
  InteractionMode,
  Message,
  ModelTier,
  OmniSSEEvent,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface WebToolCall {
  callId: string;
  engine: EngineKind;
  toolName: string;
  args: Record<string, unknown>;
  status: "running" | "success" | "error";
  result?: unknown;
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface WebTranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  mode: InteractionMode;
  engine?: EngineKind;
  modelId?: string;
  content: string;
  reasoning?: string;
  tools: WebToolCall[];
  /** Authoritative ordered parts from OpenCode; rendering prefers these once complete. */
  parts: TranscriptPart[];
  diffs: CodeDiffPayload[];
  streaming: boolean;
  usage?: { promptTokens: number; completionTokens: number };
  error?: string;
  finish?: string;
  interrupted?: boolean;
  createdAt: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

const DEFAULT_SERVER_URL =
  process.env.NEXT_PUBLIC_OMNI_SERVER_URL?.trim() || "http://127.0.0.1:3000";

const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

function normalizeAuthToken(raw?: string): string | undefined {
  const token = raw?.trim();
  return token && token !== PLACEHOLDER_AUTH_TOKEN ? token : undefined;
}

const BUILT_IN_AUTH_TOKEN = normalizeAuthToken(process.env.NEXT_PUBLIC_OMNI_AUTH_TOKEN);

function dedupeDiffs(diffs: CodeDiffPayload[]): CodeDiffPayload[] {
  const seen = new Set<string>();
  const result: CodeDiffPayload[] = [];
  for (const diff of diffs) {
    if (seen.has(diff.filePath)) continue;
    seen.add(diff.filePath);
    result.push(diff);
  }
  return result;
}

function toolsFromParts(parts: TranscriptPart[]): WebToolCall[] {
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

function upsertPart(parts: TranscriptPart[], part: TranscriptPart): TranscriptPart[] {
  const index = parts.findIndex((item) => item.partId === part.partId);
  if (index === -1) return [...parts, part];
  const next = parts.slice();
  next[index] = part;
  return next;
}

function appendPartDelta(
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

function reasoningFromParts(parts: TranscriptPart[]): string {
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
function legacyParts(input: {
  id: string;
  content: string;
  reasoning?: string;
  tools: WebToolCall[];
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

/**
 * Resolves the assistant entry for a stream event. New servers include the
 * `messageId`; older persisted/forwarded events fall back to the last
 * assistant entry for compatibility.
 */
function assistantEntryIndex(entries: WebTranscriptEntry[], messageId?: string): number {
  // When the server supplies a messageId, never fall back to an older
  // assistant turn: the entry may not have been created yet (missed
  // message.started after a reconnect) and the caller will create it.
  if (messageId) return entries.findIndex((entry) => entry.id === messageId);

  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.role === "assistant") return i;
  }
  return -1;
}

function finalizeRunningTools(
  tools: WebToolCall[],
  completedAtMs: number,
  reason: string,
): WebToolCall[] {
  return tools.map((tool) =>
    tool.status === "running"
      ? { ...tool, status: "error", result: tool.result ?? reason, completedAtMs }
      : tool,
  );
}

function finalizeRunningParts(
  parts: TranscriptPart[],
  completedAtMs: number,
  reason: string,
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

function mapPersistedMessages(messages: Message[]): WebTranscriptEntry[] {
  return messages.map((m) => {
    const rawTools = Array.isArray(m.metadata?.tools)
      ? (m.metadata.tools as Array<Record<string, unknown>>)
      : [];
    const mappedTools: WebToolCall[] = rawTools.map((t) => ({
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

export function useOmniWorkbench() {
  const [authToken, setAuthToken] = useState<string | undefined>(BUILT_IN_AUTH_TOKEN);
  const client = useMemo(
    () =>
      new OmniClient({
        baseUrl: DEFAULT_SERVER_URL,
        authToken,
      }),
    [authToken],
  );

  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSession, setActiveSession] = useState<Session | null>(null);
  const [mode, setMode] = useState<InteractionMode>("chat");
  const [workspacePath, setWorkspacePath] = useState<string>("");
  const [modelTierByMode, setModelTierByMode] = useState<Record<InteractionMode, ModelTier>>({
    chat: "local",
    code: "cloud-fast",
  });
  const [localModelByMode, setLocalModelByMode] = useState<
    Record<InteractionMode, string | undefined>
  >({ chat: undefined, code: undefined });

  const [transcript, setTranscript] = useState<WebTranscriptEntry[]>([]);
  const [sessionDiffs, setSessionDiffs] = useState<CodeDiffPayload[]>([]);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [pendingForms, setPendingForms] = useState<FormRequest[]>([]);

  const [isRunning, setIsRunning] = useState(false);
  const [liveTps, setLiveTps] = useState(0);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [mcpTools, setMcpTools] = useState<MCPToolSummary[]>([]);
  const [toast, setToast] = useState<{ text: string; tone: "info" | "success" | "warn" | "error" } | null>(
    null,
  );

  const activeSessionIdRef = useRef<string | null>(null);
  /** In-flight "stop" request so regenerate/recall never races an abort. */
  const abortInFlightRef = useRef<Promise<void> | null>(null);
  const modeRef = useRef<InteractionMode>(mode);
  // Deltas at/before this timestamp are already included in an activeStream
  // snapshot fetched after an SSE reconnect; ignore replayed duplicates.
  const snapshotCutoffRef = useRef<Map<string, number>>(new Map());
  const selectSeqRef = useRef(0);
  const streamStartRef = useRef(0);
  const streamCharsRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  activeSessionIdRef.current = activeSession?.id ?? null;
  modeRef.current = mode;

  const notify = useCallback(
    (text: string, tone: "info" | "success" | "warn" | "error" = "info") => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      setToast({ text, tone });
      toastTimerRef.current = setTimeout(() => setToast(null), 3200);
    },
    [],
  );

  // The agent server generates a per-machine token on first start. When the
  // Next build did not inline one, ask the same-origin web route for it.
  useEffect(() => {
    if (BUILT_IN_AUTH_TOKEN) return;
    let cancelled = false;
    void fetch("/api/local-token")
      .then((res) => (res.ok ? (res.json() as Promise<{ token?: string | null }>) : null))
      .then((data) => {
        if (!cancelled && data?.token) setAuthToken(data.token);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const refreshTelemetry = useCallback(async () => {
    const [h, tools, approvals, list] = await Promise.all([
      client.getHealth().catch(() => null),
      client.listMCPTools().catch(() => []),
      client.listPendingApprovals().catch(() => []),
      client.listSessions().catch(() => null),
    ]);
    if (h) setHealth(h);
    setMcpTools(tools);
    setPendingApprovals(approvals);
    if (list) setSessions(list);
  }, [client]);

  const handleSSEEvent = useCallback(
    (event: OmniSSEEvent) => {
      const currentSid = activeSessionIdRef.current;

      if (event.type === "approval.requested") {
        setPendingApprovals((prev) =>
          prev.some((a) => a.id === event.payload.request.id)
            ? prev
            : [...prev, event.payload.request],
        );
        notify(`Approval required: ${event.payload.request.toolName}`, "warn");
        return;
      }

      if (event.type === "approval.resolved") {
        setPendingApprovals((prev) => prev.filter((a) => a.id !== event.payload.request.id));
        return;
      }

      if (event.type === "form.requested") {
        setPendingForms((prev) =>
          prev.some((form) => form.id === event.payload.form.id)
            ? prev
            : [...prev, event.payload.form],
        );
        notify(`OpenCode question: ${event.payload.form.title}`, "warn");
        return;
      }

      if (event.type === "form.resolved") {
        setPendingForms((prev) => prev.filter((form) => form.id !== event.payload.formId));
        return;
      }

      if (event.type === "session.updated") {
        const updated = event.payload.session;
        if (updated.id === currentSid) {
          setActiveSession(updated);
          setMode(updated.mode);
        }
        setSessions((prev) =>
          prev.some((s) => s.id === updated.id)
            ? prev.map((s) => (s.id === updated.id ? updated : s))
            : [updated, ...prev],
        );
        return;
      }

      // Strictly ignore per-session streaming events unless they match the currently open session
      if (!currentSid || event.sessionId !== currentSid) {
        return;
      }

      switch (event.type) {
        case "mode.switched": {
          setMode(event.payload.to);
          const label = event.payload.to === "code" ? "Code" : "Chat";
          setTranscript((prev) => [
            ...prev,
            {
              id: `sys-mode-${event.eventId}`,
              role: "system",
              mode: event.payload.to,
              content: `Mode switched to ${label} (${event.payload.bridgedMemoryCount} memories synced)`,
              tools: [],
              parts: [],
              diffs: [],
              streaming: false,
              createdAt: event.timestamp,
            },
          ]);
          break;
        }

        case "message.started": {
          setIsRunning(true);
          streamStartRef.current = Date.now();
          streamCharsRef.current = 0;
          setLiveTps(0);
          const { messageId, engine, modelId } = event.payload;
          setTranscript((prev) => {
            const existing = prev.findIndex((entry) => entry.id === messageId);
            if (existing !== -1) {
              return prev.map((entry, index) =>
                index === existing
                  ? {
                      ...entry,
                      mode: engine === "opencode" ? "code" : "chat",
                      engine,
                      modelId,
                      streaming: true,
                    }
                  : entry,
              );
            }
            return [
              ...prev,
              {
                id: messageId,
                role: "assistant",
                mode: engine === "opencode" ? "code" : "chat",
                engine,
                modelId,
                content: "",
                reasoning: "",
                tools: [],
                parts: [],
                diffs: [],
                streaming: true,
                createdAt: event.timestamp,
                startedAtMs: streamStartRef.current,
              },
            ];
          });
          break;
        }

        case "message.part.started":
        case "message.part.updated": {
          const { messageId, part } = event.payload;
          const cutoff = snapshotCutoffRef.current.get(messageId);
          if (cutoff !== undefined && Date.parse(event.timestamp) <= cutoff) {
            break;
          }
          setIsRunning(true);
          setTranscript((prev) => {
            const existing = prev.findIndex((entry) => entry.id === messageId);
            if (existing === -1) {
              return [
                ...prev,
                {
                  id: messageId,
                  role: "assistant",
                  mode: modeRef.current,
                  content: "",
                  reasoning: "",
                  tools: [],
                  parts: [part],
                  diffs: [],
                  streaming: true,
                  createdAt: event.timestamp,
                  startedAtMs: streamStartRef.current || Date.now(),
                },
              ];
            }
            return prev.map((item, index) =>
              index === existing
                ? {
                    ...item,
                    parts: upsertPart(item.parts, part),
                    streaming: true,
                  }
                : item,
            );
          });
          break;
        }

        case "message.part.delta": {
          const { messageId, partId, kind, delta } = event.payload;
          const cutoff = snapshotCutoffRef.current.get(messageId);
          if (cutoff !== undefined && Date.parse(event.timestamp) <= cutoff) {
            break;
          }
          setIsRunning(true);
          if (streamStartRef.current === 0) {
            streamStartRef.current = Date.now();
          }
          streamCharsRef.current += delta.length;
          const elapsed = Math.max(0.15, (Date.now() - streamStartRef.current) / 1000);
          setLiveTps(Math.round((streamCharsRef.current / 4 / elapsed) * 10) / 10);
          setTranscript((prev) => {
            const existing = prev.findIndex((entry) => entry.id === messageId);
            if (existing === -1) {
              return [
                ...prev,
                {
                  id: messageId,
                  role: "assistant",
                  mode: modeRef.current,
                  content: "",
                  reasoning: "",
                  tools: [],
                  parts: [{ kind, partId, text: delta }],
                  diffs: [],
                  streaming: true,
                  createdAt: event.timestamp,
                  startedAtMs: streamStartRef.current || Date.now(),
                },
              ];
            }
            return prev.map((item, index) =>
              index === existing
                ? {
                    ...item,
                    parts: appendPartDelta(item.parts, partId, kind, delta),
                    streaming: true,
                  }
                : item,
            );
          });
          break;
        }

        case "message.completed": {
          setIsRunning(false);
          setLiveTps(0);
          const completedAtMs = Date.now();
          const {
            messageId,
            content,
            engine,
            modelId,
            reasoning,
            usage,
            parts: completedParts,
            finish,
            error: completedError,
            interrupted,
          } = event.payload;
          snapshotCutoffRef.current.delete(messageId);
          const authoritativeParts =
            Array.isArray(completedParts) && completedParts.length > 0
              ? completedParts
              : undefined;
          const authoritativeTools = authoritativeParts
            ? toolsFromParts(authoritativeParts)
            : undefined;
          const authoritativeReasoning = authoritativeParts
            ? reasoningFromParts(authoritativeParts)
            : undefined;
          setTranscript((prev) => {
            const existing = prev.findIndex((entry) => entry.id === messageId);
            if (existing === -1) {
              return [
                ...prev,
                {
                  id: messageId,
                  role: "assistant",
                  mode: engine === "opencode" ? "code" : "chat",
                  engine,
                  modelId,
                  content,
                  reasoning: reasoning ?? authoritativeReasoning ?? "",
                  tools: authoritativeTools ?? [],
                  parts: authoritativeParts ?? [],
                  diffs: [],
                  streaming: false,
                  usage,
                  ...(completedError ? { error: completedError.message } : {}),
                  ...(finish ? { finish } : {}),
                  ...(interrupted ? { interrupted: true } : {}),
                  createdAt: event.timestamp,
                  startedAtMs: streamStartRef.current || completedAtMs,
                  completedAtMs,
                },
              ];
            }
            return prev.map((item, index) =>
              index === existing
                ? {
                    ...item,
                    content,
                    engine,
                    modelId,
                    reasoning: reasoning ?? authoritativeReasoning ?? item.reasoning,
                    usage,
                    streaming: false,
                    completedAtMs,
                    ...(authoritativeParts
                      ? { parts: authoritativeParts, tools: authoritativeTools ?? [] }
                      : {
                          tools: finalizeRunningTools(
                            item.tools,
                            completedAtMs,
                            "未收到工具结果（回合已结束或连接中断）",
                          ),
                          parts: finalizeRunningParts(
                            item.parts,
                            completedAtMs,
                            "未收到工具结果（回合已结束或连接中断）",
                          ),
                        }),
                    ...(completedError ? { error: completedError.message } : {}),
                    ...(finish ? { finish } : {}),
                    ...(interrupted ? { interrupted: true } : {}),
                  }
                : item,
            );
          });
          break;
        }

        case "code.diff": {
          const diff = event.payload;
          setSessionDiffs((prev) => dedupeDiffs([diff, ...prev]));
          setSelectedDiffPath(diff.filePath);
          setTranscript((prev) => {
            const target = assistantEntryIndex(prev, diff.messageId);
            if (target !== -1) {
              return prev.map((entry, index) =>
                index === target
                  ? {
                      ...entry,
                      diffs: dedupeDiffs([diff, ...entry.diffs]),
                    }
                  : entry,
              );
            }
            return [
              ...prev,
              {
                id: diff.messageId ?? `diff-${crypto.randomUUID()}`,
                role: "assistant",
                mode: "code",
                engine: "opencode",
                content: "",
                tools: [],
                parts: [],
                diffs: [diff],
                streaming: false,
                createdAt: event.timestamp,
              },
            ];
          });
          break;
        }

        case "error": {
          setIsRunning(false);
          setLiveTps(0);
          notify(event.payload.message, "error");
          const completedAtMs = Date.now();
          setTranscript((prev) => {
            let streamingIndex = -1;
            for (let i = prev.length - 1; i >= 0; i--) {
              if (prev[i]?.role === "assistant" && prev[i]?.streaming) {
                streamingIndex = i;
                break;
              }
            }
            if (streamingIndex !== -1) {
              return prev.map((entry, index) =>
                index === streamingIndex
                  ? {
                      ...entry,
                      streaming: false,
                      completedAtMs,
                      error: event.payload.message,
                      tools: finalizeRunningTools(
                        entry.tools,
                        completedAtMs,
                        "工具执行未完成（回合异常结束）",
                      ),
                      parts: finalizeRunningParts(
                        entry.parts,
                        completedAtMs,
                        "工具执行未完成（回合异常结束）",
                      ),
                    }
                  : entry,
              );
            }
            return [
              ...prev,
              {
                id: `err-${crypto.randomUUID()}`,
                role: "assistant",
                mode: modeRef.current,
                engine: modeRef.current === "code" ? "opencode" : "mastra",
                content: "",
                tools: [],
                parts: [],
                diffs: [],
                streaming: false,
                error: event.payload.message,
                createdAt: event.timestamp,
              },
            ];
          });
          break;
        }

        default:
          break;
      }
    },
    [notify],
  );

  useEffect(() => {
    void refreshTelemetry();
    const savedWs =
      typeof window !== "undefined" ? window.localStorage.getItem("matrix-code-workspace") : null;
    if (savedWs) {
      setWorkspacePath(savedWs);
    } else {
      void client
        .listWorkspaces()
        .then((res) => {
          if (res.defaultWorkspace) setWorkspacePath(res.defaultWorkspace);
        })
        .catch(() => {});
    }
    const unsub = client.subscribeEvents(null, {
      onEvent: handleSSEEvent,
      onStateChange: setConnectionState,
    });
    const healthInterval = setInterval(() => {
      void client
        .getHealth()
        .then(setHealth)
        .catch(() => {});
    }, 15_000);
    // Approval requests can be missed during a long stream or disconnect; they
    // are the one event where missing it blocks the agent for minutes.
    const approvalsInterval = setInterval(() => {
      void client
        .listPendingApprovals()
        .then(setPendingApprovals)
        .catch(() => {});
    }, 10_000);
    return () => {
      unsub();
      clearInterval(healthInterval);
      clearInterval(approvalsInterval);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [client, handleSSEEvent, refreshTelemetry]);

  const startNewSession = useCallback(() => {
    selectSeqRef.current += 1;
    snapshotCutoffRef.current.clear();
    setActiveSession(null);
    activeSessionIdRef.current = null;
    if (typeof window !== "undefined") {
      window.sessionStorage.removeItem("matrix-active-session-id");
    }
    setTranscript([]);
    setSessionDiffs([]);
    setSelectedDiffPath(null);
    setIsRunning(false);
    setLiveTps(0);
  }, []);

  const renameSession = useCallback(
    async (sessionId: string, rawTitle: string) => {
      const title = rawTitle.trim();
      if (!title) return;
      try {
        const updated = await client.renameSession(sessionId, title);
        setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
        setActiveSession((prev) => (prev?.id === updated.id ? updated : prev));
        notify("已重命名对话", "success");
      } catch (err) {
        notify(err instanceof Error ? err.message : "重命名失败", "error");
      }
    },
    [client, notify],
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await client.deleteSession(sessionId);
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        if (activeSessionIdRef.current === sessionId) {
          setActiveSession(null);
          activeSessionIdRef.current = null;
          setTranscript([]);
          setSessionDiffs([]);
          setSelectedDiffPath(null);
          setIsRunning(false);
          setLiveTps(0);
        }
        notify("已删除对话记录", "info");
      } catch (err) {
        notify(err instanceof Error ? err.message : "删除失败", "error");
      }
    },
    [client, notify],
  );

  const modelTier: ModelTier = modelTierByMode[mode];

  const localModels = useMemo(
    () => health?.services.mlxModels ?? [],
    [health?.services.mlxModels],
  );
  const defaultLocalModelId = useMemo(() => {
    const fast = localModels.find((m) => m.role === "fast")?.id;
    const primary = localModels.find((m) => m.role === "primary")?.id;
    return (mode === "code" ? (primary ?? fast) : (fast ?? primary)) ?? localModels[0]?.id;
  }, [localModels, mode]);
  const localModelId = localModelByMode[mode] ?? defaultLocalModelId;

  const setModelSelection = useCallback((nextTier: ModelTier, modelId?: string) => {
    const targetMode = modeRef.current;
    setModelTierByMode((prev) => ({ ...prev, [targetMode]: nextTier }));
    if (nextTier === "local" && modelId) {
      setLocalModelByMode((prev) => ({ ...prev, [targetMode]: modelId }));
    }
  }, []);

  const setModelTier = useCallback((nextTier: ModelTier) => {
    setModelTierByMode((prev) => ({ ...prev, [modeRef.current]: nextTier }));
  }, []);

  const selectSession = useCallback(
    async (sessionId: string) => {
      const seq = ++selectSeqRef.current;
      try {
        const { session, messages, activeStream } = await client.getSession(sessionId);
        if (seq !== selectSeqRef.current) return;

        snapshotCutoffRef.current.clear();
        activeSessionIdRef.current = session.id;
        setActiveSession(session);
        setMode(session.mode);
        setModelTierByMode((prev) => ({ ...prev, [session.mode]: session.modelTier }));
        if (typeof window !== "undefined") {
          window.sessionStorage.setItem("matrix-active-session-id", session.id);
        }
        if (session.mode === "code" && session.workspacePath) {
          setWorkspacePath(session.workspacePath);
        }
        void client
          .listForms(session.id)
          .then((forms) => {
            if (seq === selectSeqRef.current) setPendingForms(forms);
          })
          .catch(() => {});

        const mapped = mapPersistedMessages(messages);
        const persistedDiffs = dedupeDiffs(
          [...mapped].reverse().flatMap((entry) => entry.diffs),
        );
        const activeDiffs = activeStream?.diffs ?? [];
        const availableDiffs = dedupeDiffs([...activeDiffs, ...persistedDiffs]);

        if (activeStream && !mapped.some((m) => m.id === activeStream.messageId)) {
          const startedAtMs = Date.parse(activeStream.startedAt) || Date.now();
          streamStartRef.current = startedAtMs;
          streamCharsRef.current = activeStream.content.length + activeStream.reasoning.length;
          snapshotCutoffRef.current.set(
            activeStream.messageId,
            Date.parse(activeStream.updatedAt) || Date.now(),
          );
          const activeTools = activeStream.tools.map((t) => ({
            callId: t.callId,
            engine: t.engine,
            toolName: t.toolName,
            args: t.args,
            status: t.status,
            result: t.result,
            startedAtMs: Date.parse(t.startedAt) || startedAtMs,
            completedAtMs: t.completedAt ? Date.parse(t.completedAt) : undefined,
          }));
          mapped.push({
            id: activeStream.messageId,
            role: "assistant",
            mode: activeStream.engine === "opencode" ? "code" : "chat",
            engine: activeStream.engine,
            modelId: activeStream.modelId,
            content: activeStream.content,
            reasoning: activeStream.reasoning,
            tools: activeTools,
            parts:
              activeStream.parts && activeStream.parts.length > 0
                ? activeStream.parts
                : legacyParts({
                    id: activeStream.messageId,
                    content: activeStream.content,
                    reasoning: activeStream.reasoning,
                    tools: activeTools,
                  }),
            diffs: activeDiffs,
            streaming: true,
            createdAt: activeStream.startedAt,
            startedAtMs,
          });
          setTranscript(mapped);
          setIsRunning(true);
        } else {
          setTranscript(mapped);
          setIsRunning(false);
          setLiveTps(0);
        }

        // Diffs from every persisted turn must remain inspectable after reload.
        setSessionDiffs(availableDiffs);
        setSelectedDiffPath(availableDiffs[0]?.filePath ?? null);
      } catch (err) {
        if (seq !== selectSeqRef.current) return;
        notify(err instanceof Error ? err.message : "Failed to load session", "error");
      }
    },
    [client, notify],
  );

  const inspectDiff = useCallback((diff: CodeDiffPayload) => {
    setSessionDiffs((prev) => dedupeDiffs([diff, ...prev]));
    setSelectedDiffPath(diff.filePath);
  }, []);

  const selectWorkspace = useCallback(
    async (nextPath: string) => {
      const cleaned = nextPath.trim();
      if (!cleaned) return;
      try {
        const current = activeSession;
        if (current && current.mode === "code") {
          const updated = await client.updateSessionWorkspace(current.id, cleaned);
          setActiveSession(updated);
          setSessions((prev) => prev.map((s) => (s.id === updated.id ? updated : s)));
          const finalPath = updated.workspacePath ?? cleaned;
          setWorkspacePath(finalPath);
          window.localStorage.setItem("matrix-code-workspace", finalPath);
        } else {
          setWorkspacePath(cleaned);
          window.localStorage.setItem("matrix-code-workspace", cleaned);
        }
        const folderName = cleaned.split("/").filter(Boolean).pop() ?? cleaned;
        notify(`已切换项目目录：${folderName}`, "success");
      } catch (err) {
        notify(err instanceof Error ? err.message : "切换项目目录失败", "error");
      }
    },
    [activeSession, client, notify],
  );

  const listWorkspaces = useCallback(
    (dir?: string): Promise<WorkspaceListResponse> => client.listWorkspaces(dir),
    [client],
  );

  const pickWorkspaceFolder = useCallback(
    () => client.pickWorkspaceFolder(),
    [client],
  );

  const switchMode = useCallback(
    async (nextMode: InteractionMode) => {
      if (nextMode === modeRef.current) return;
      selectSeqRef.current += 1;
      snapshotCutoffRef.current.clear();
      setMode(nextMode);
      // Directly enter a clean new conversation page in the target mode (strict Chat/Code isolation)
      setActiveSession(null);
      activeSessionIdRef.current = null;
      if (typeof window !== "undefined") {
        window.sessionStorage.removeItem("matrix-active-session-id");
      }
      setTranscript([]);
      setSessionDiffs([]);
      setSelectedDiffPath(null);
      setIsRunning(false);
      setLiveTps(0);
    },
    [],
  );

  // Restore last active session on page refresh so in-flight streams resume seamlessly
  useEffect(() => {
    if (typeof window === "undefined") return;
    const savedSessionId = window.sessionStorage.getItem("matrix-active-session-id");
    if (savedSessionId) {
      void selectSession(savedSessionId);
    }
  }, [selectSession]);

  // A reconnect can miss tool/reasoning/approval events that are no longer in
  // the SSE replay ring. Re-fetch the active session snapshot and approvals.
  const lastConnectionStateRef = useRef<ConnectionState>("connecting");
  useEffect(() => {
    const previous = lastConnectionStateRef.current;
    lastConnectionStateRef.current = connectionState;
    if (connectionState !== "connected" || previous !== "reconnecting") return;

    const sessionId = activeSessionIdRef.current;
    if (sessionId) void selectSession(sessionId);
    void client
      .listPendingApprovals()
      .then(setPendingApprovals)
      .catch(() => {});
    if (sessionId) {
      void client
        .listForms(sessionId)
        .then(setPendingForms)
        .catch(() => {});
    }
  }, [client, connectionState, selectSession]);

  const sendMessage = useCallback(
    async (rawText: string, attachments?: ChatAttachment[]) => {
      const content = rawText.trim();
      if (!content && !attachments?.length) return;
      let localUserId: string | null = null;

      try {
        let current = activeSession;
        if (!current) {
          current = await client.createSession({
            mode: modeRef.current,
            title: (content || attachments?.[0]?.name || "Attachment").slice(0, 56),
            workspacePath: modeRef.current === "code" && workspacePath ? workspacePath : undefined,
            modelTier,
          });
          const created = current;
          setActiveSession(created);
          activeSessionIdRef.current = created.id;
          if (typeof window !== "undefined") {
            window.sessionStorage.setItem("matrix-active-session-id", created.id);
          }
          setSessions((prev) =>
            prev.some((s) => s.id === created.id)
              ? prev.map((s) => (s.id === created.id ? created : s))
              : [created, ...prev],
          );
        }

        localUserId = `user-${crypto.randomUUID()}`;
        setTranscript((prev) => [
          ...prev,
          {
            id: localUserId!,
            role: "user",
            mode: current!.mode,
            content,
            tools: [],
            parts: [],
            diffs: [],
            streaming: false,
            createdAt: new Date().toISOString(),
          },
        ]);

        setIsRunning(true);
        await client.sendMessage(current.id, {
          content,
          platform: "web",
          modelTier,
          ...(modelTier === "local" && localModelId ? { localModelId } : {}),
          ...(attachments?.length ? { attachments } : {}),
        });
      } catch (err) {
        setIsRunning(false);
        // The server never accepted this turn (e.g. SESSION_BUSY): roll back the
        // optimistic user bubble so the transcript matches the persisted history.
        if (localUserId) {
          setTranscript((prev) => prev.filter((m) => m.id !== localUserId));
        }
        notify(err instanceof Error ? err.message : "Failed to send message", "error");
      }
    },
    [activeSession, client, localModelId, modelTier, notify, workspacePath],
  );

  const abortGeneration = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    snapshotCutoffRef.current.clear();
    const completedAtMs = Date.now();
    setIsRunning(false);
    setLiveTps(0);
    setTranscript((prev) =>
      prev.map((m) => {
        if (!m.streaming) return m;
        return {
          ...m,
          streaming: false,
          completedAtMs,
          tools: finalizeRunningTools(m.tools, completedAtMs, "用户已中断，未收到工具结果"),
          parts: finalizeRunningParts(m.parts, completedAtMs, "用户已中断，未收到工具结果"),
        };
      }),
    );
    if (sid) {
      let request: Promise<void> | null = null;
      request = (async (): Promise<void> => {
        try {
          await client.abortSession(sid);
        } catch {
          // A concurrent truncate may have already stopped the turn (409).
        } finally {
          if (request && abortInFlightRef.current === request) {
            abortInFlightRef.current = null;
          }
        }
      })();
      abortInFlightRef.current = request;
      await request;
    }
    notify("Generation interrupted", "warn");
  }, [client, notify]);

  const recallMessage = useCallback(
    async (entryIndex: number): Promise<string | null> => {
      const target = transcript[entryIndex];
      if (!target || target.role !== "user") return null;
      // An in-flight "stop" must finish first, otherwise the truncate below
      // races the server-side abort and fails with SESSION_BUSY.
      await abortInFlightRef.current;

      const sid = activeSessionIdRef.current;
      const persistedBefore = transcript
        .slice(0, entryIndex)
        .filter((m) => m.role === "user" || (m.role === "assistant" && !m.error)).length;

      try {
        if (sid) {
          await client.truncateSession(sid, persistedBefore);
        }
        setIsRunning(false);
        setLiveTps(0);
        setTranscript((prev) => prev.slice(0, entryIndex));
        notify("已撤回对话，提示词已回填至输入框", "info");
        return target.content;
      } catch (err) {
        notify(err instanceof Error ? err.message : "撤回失败", "error");
        return null;
      }
    },
    [client, notify, transcript],
  );

  const regenerateMessage = useCallback(
    async (entryIndex: number): Promise<void> => {
      const target = transcript[entryIndex];
      if (!target || target.role !== "assistant") return;

      // Find the preceding user message that triggered this assistant turn
      let userIndex = -1;
      for (let i = entryIndex - 1; i >= 0; i--) {
        if (transcript[i]?.role === "user") {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;

      const userPrompt = transcript[userIndex]!.content;
      const sid = activeSessionIdRef.current;
      // Wait for an in-flight "stop" so truncate does not race the abort.
      await abortInFlightRef.current;
      const persistedBeforeUser = transcript
        .slice(0, userIndex)
        .filter((m) => m.role === "user" || (m.role === "assistant" && !m.error)).length;

      try {
        if (sid) {
          await client.truncateSession(sid, persistedBeforeUser);
        }
        setIsRunning(false);
        setLiveTps(0);
        setTranscript((prev) => prev.slice(0, userIndex));
        await sendMessage(userPrompt);
      } catch (err) {
        notify(err instanceof Error ? err.message : "重做失败", "error");
      }
    },
    [client, notify, sendMessage, transcript],
  );

  const editAndResendMessage = useCallback(
    async (entryIndex: number, rawContent: string): Promise<void> => {
      const nextContent = rawContent.trim();
      const target = transcript[entryIndex];
      if (!nextContent || !target || target.role !== "user") return;

      const sid = activeSessionIdRef.current;
      // Wait for an in-flight "stop" so truncate does not race the abort.
      await abortInFlightRef.current;
      const persistedBefore = transcript
        .slice(0, entryIndex)
        .filter((m) => m.role === "user" || (m.role === "assistant" && !m.error)).length;

      try {
        if (sid) {
          await client.truncateSession(sid, persistedBefore);
        }
        setIsRunning(false);
        setLiveTps(0);
        setTranscript((prev) => prev.slice(0, entryIndex));
        await sendMessage(nextContent);
      } catch (err) {
        notify(err instanceof Error ? err.message : "修改重做失败", "error");
      }
    },
    [client, notify, sendMessage, transcript],
  );

  const replyApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      try {
        await client.submitApprovalDecision(approvalId, {
          decision,
          platform: "web",
        });
        setPendingApprovals((prev) => prev.filter((a) => a.id !== approvalId));
        notify(
          decision === "deny" ? "Action denied" : "Approved",
          decision === "deny" ? "warn" : "success",
        );
      } catch (err) {
        notify(err instanceof Error ? err.message : "Failed to submit decision", "error");
      }
    },
    [client, notify],
  );

  const replyForm = useCallback(
    async (formId: string, answer: Record<string, string | number | boolean | string[]>) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      try {
        await client.replyForm(sid, formId, answer);
        setPendingForms((prev) => prev.filter((form) => form.id !== formId));
        notify("已回答 OpenCode 问题", "success");
      } catch (err) {
        notify(err instanceof Error ? err.message : "回答失败", "error");
      }
    },
    [client, notify],
  );

  const cancelForm = useCallback(
    async (formId: string) => {
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      try {
        await client.cancelForm(sid, formId);
        setPendingForms((prev) => prev.filter((form) => form.id !== formId));
        notify("已取消 OpenCode 问题", "info");
      } catch (err) {
        notify(err instanceof Error ? err.message : "取消失败", "error");
      }
    },
    [client, notify],
  );

  return {
    client,
    serverUrl: client.baseUrl,
    sessions,
    activeSession,
    mode,
    workspacePath,
    selectWorkspace,
    listWorkspaces,
    pickWorkspaceFolder,
    modelTier,
    localModels,
    localModelId,
    setModelSelection,
    setModelTier,
    transcript,
    sessionDiffs,
    selectedDiffPath,
    setSelectedDiffPath,
    inspectDiff,
    pendingApprovals,
    pendingForms,
    isRunning,
    liveTps,
    connectionState,
    health,
    mcpTools,
    toast,
    refreshTelemetry,
    startNewSession,
    renameSession,
    deleteSession,
    selectSession,
    switchMode,
    sendMessage,
    abortGeneration,
    recallMessage,
    regenerateMessage,
    editAndResendMessage,
    replyApproval,
    replyForm,
    cancelForm,
  };
}
