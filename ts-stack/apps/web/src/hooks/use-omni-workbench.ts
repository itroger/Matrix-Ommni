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
  CodeDiffPayload,
  EngineKind,
  InteractionMode,
  Message,
  ModelTier,
  OmniSSEEvent,
  Session,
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
  diffs: CodeDiffPayload[];
  streaming: boolean;
  usage?: { promptTokens: number; completionTokens: number };
  error?: string;
  createdAt: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

const DEFAULT_SERVER_URL =
  process.env.NEXT_PUBLIC_OMNI_SERVER_URL?.trim() || "http://127.0.0.1:3000";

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

    return {
      id: m.id,
      role: m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant",
      mode: m.mode,
      engine: (m.metadata?.engine as EngineKind | undefined) ?? (m.mode === "code" ? "opencode" : "mastra"),
      modelId: m.metadata?.modelId as string | undefined,
      content: m.content,
      reasoning: typeof m.metadata?.reasoning === "string" ? m.metadata.reasoning : undefined,
      tools: mappedTools,
      diffs: rawDiffs,
      usage,
      streaming: false,
      createdAt: m.createdAt,
    };
  });
}

export function useOmniWorkbench() {
  const client = useMemo(
    () =>
      new OmniClient({
        baseUrl: DEFAULT_SERVER_URL,
        authToken: process.env.NEXT_PUBLIC_OMNI_AUTH_TOKEN || undefined,
      }),
    [],
  );

  const [sessions, setSessions] = useState<Session[]>([]);
  const [activeSession, setActiveSession] = useState<Session | null>(null);
  const [mode, setMode] = useState<InteractionMode>("chat");
  const [workspacePath, setWorkspacePath] = useState<string>("");
  const [modelTierByMode, setModelTierByMode] = useState<Record<InteractionMode, ModelTier>>({
    chat: "local",
    code: "cloud-fast",
  });

  const [transcript, setTranscript] = useState<WebTranscriptEntry[]>([]);
  const [sessionDiffs, setSessionDiffs] = useState<CodeDiffPayload[]>([]);
  const [selectedDiffPath, setSelectedDiffPath] = useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);

  const [isRunning, setIsRunning] = useState(false);
  const [liveTps, setLiveTps] = useState(0);
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [mcpTools, setMcpTools] = useState<MCPToolSummary[]>([]);
  const [toast, setToast] = useState<{ text: string; tone: "info" | "success" | "warn" | "error" } | null>(
    null,
  );

  const activeSessionIdRef = useRef<string | null>(null);
  const modeRef = useRef<InteractionMode>(mode);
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
            if (prev.some((m) => m.id === messageId)) return prev;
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
                diffs: [],
                streaming: true,
                createdAt: event.timestamp,
                startedAtMs: streamStartRef.current,
              },
            ];
          });
          break;
        }

        case "message.delta": {
          const { messageId, delta, reasoningDelta } = event.payload;
          if (streamStartRef.current === 0) {
            streamStartRef.current = Date.now();
          }
          setIsRunning(true);
          streamCharsRef.current += delta.length + (reasoningDelta?.length ?? 0);
          const elapsed = Math.max(0.15, (Date.now() - streamStartRef.current) / 1000);
          setLiveTps(Math.round((streamCharsRef.current / 4 / elapsed) * 10) / 10);
          setTranscript((prev) => {
            if (!prev.some((m) => m.id === messageId)) {
              return [
                ...prev,
                {
                  id: messageId,
                  role: "assistant",
                  mode: modeRef.current,
                  content: delta,
                  reasoning: reasoningDelta ?? "",
                  tools: [],
                  diffs: [],
                  streaming: true,
                  createdAt: event.timestamp,
                  startedAtMs: streamStartRef.current,
                },
              ];
            }
            return prev.map((item) =>
              item.id === messageId
                ? {
                    ...item,
                    content: item.content + delta,
                    reasoning: reasoningDelta
                      ? (item.reasoning ?? "") + reasoningDelta
                      : item.reasoning,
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
          const { messageId, content, engine, modelId, usage } = event.payload;
          setTranscript((prev) => {
            if (!prev.some((m) => m.id === messageId)) {
              return [
                ...prev,
                {
                  id: messageId,
                  role: "assistant",
                  mode: engine === "opencode" ? "code" : "chat",
                  engine,
                  modelId,
                  content,
                  tools: [],
                  diffs: [],
                  streaming: false,
                  usage,
                  createdAt: event.timestamp,
                  startedAtMs: streamStartRef.current || completedAtMs,
                  completedAtMs,
                },
              ];
            }
            return prev.map((item) =>
              item.id === messageId
                ? { ...item, content, engine, modelId, usage, streaming: false, completedAtMs }
                : item,
            );
          });
          break;
        }

        case "tool.call": {
          const { callId, engine, toolName, args } = event.payload;
          const startedAtMs = Date.now();
          setTranscript((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === "assistant") {
              return [
                ...prev.slice(0, -1),
                {
                  ...last,
                  tools: [
                    ...last.tools,
                    { callId, engine, toolName, args, status: "running", startedAtMs },
                  ],
                },
              ];
            }
            return [
              ...prev,
              {
                id: `tool-turn-${callId}`,
                role: "assistant",
                mode: engine === "opencode" ? "code" : "chat",
                engine,
                content: "",
                tools: [{ callId, engine, toolName, args, status: "running", startedAtMs }],
                diffs: [],
                streaming: true,
                createdAt: event.timestamp,
                startedAtMs,
              },
            ];
          });
          break;
        }

        case "tool.result": {
          const { callId, ok, result } = event.payload;
          const completedAtMs = Date.now();
          setTranscript((prev) =>
            prev.map((item) =>
              item.tools.some((t) => t.callId === callId)
                ? {
                    ...item,
                    tools: item.tools.map((t) =>
                      t.callId === callId
                        ? { ...t, status: ok ? "success" : "error", result, completedAtMs }
                        : t,
                    ),
                  }
                : item,
            ),
          );
          break;
        }

        case "code.diff": {
          const diff = event.payload;
          setSessionDiffs((prev) => [diff, ...prev.filter((d) => d.filePath !== diff.filePath)]);
          setSelectedDiffPath(diff.filePath);
          setTranscript((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === "assistant") {
              return [...prev.slice(0, -1), { ...last, diffs: [...last.diffs, diff] }];
            }
            return [
              ...prev,
              {
                id: `diff-${crypto.randomUUID()}`,
                role: "assistant",
                mode: "code",
                engine: "opencode",
                content: "",
                tools: [],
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
          setTranscript((prev) => {
            const last = prev[prev.length - 1];
            if (last && last.role === "assistant" && last.streaming) {
              return [
                ...prev.slice(0, -1),
                { ...last, streaming: false, error: event.payload.message },
              ];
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
    return () => {
      unsub();
      clearInterval(healthInterval);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [client, handleSSEEvent, refreshTelemetry]);

  const startNewSession = useCallback(() => {
    selectSeqRef.current += 1;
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

  const setModelTier = useCallback((nextTier: ModelTier) => {
    setModelTierByMode((prev) => ({ ...prev, [modeRef.current]: nextTier }));
  }, []);

  const selectSession = useCallback(
    async (sessionId: string) => {
      const seq = ++selectSeqRef.current;
      try {
        const { session, messages, activeStream } = await client.getSession(sessionId);
        if (seq !== selectSeqRef.current) return;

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

        const mapped = mapPersistedMessages(messages);
        if (activeStream && !mapped.some((m) => m.id === activeStream.messageId)) {
          const startedAtMs = Date.parse(activeStream.startedAt) || Date.now();
          streamStartRef.current = startedAtMs;
          streamCharsRef.current = activeStream.content.length + activeStream.reasoning.length;
          mapped.push({
            id: activeStream.messageId,
            role: "assistant",
            mode: activeStream.engine === "opencode" ? "code" : "chat",
            engine: activeStream.engine,
            modelId: activeStream.modelId,
            content: activeStream.content,
            reasoning: activeStream.reasoning,
            tools: activeStream.tools.map((t) => ({
              callId: t.callId,
              engine: t.engine,
              toolName: t.toolName,
              args: t.args,
              status: t.status,
              result: t.result,
              startedAtMs: Date.parse(t.startedAt) || startedAtMs,
              completedAtMs: t.completedAt ? Date.parse(t.completedAt) : undefined,
            })),
            diffs: activeStream.diffs,
            streaming: true,
            createdAt: activeStream.startedAt,
            startedAtMs,
          });
          setTranscript(mapped);
          setSessionDiffs(activeStream.diffs);
          setSelectedDiffPath(activeStream.diffs[0]?.filePath ?? null);
          setIsRunning(true);
        } else {
          setTranscript(mapped);
          setSessionDiffs([]);
          setSelectedDiffPath(null);
          setIsRunning(false);
          setLiveTps(0);
        }
      } catch (err) {
        if (seq !== selectSeqRef.current) return;
        notify(err instanceof Error ? err.message : "Failed to load session", "error");
      }
    },
    [client, notify],
  );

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

  const sendMessage = useCallback(
    async (rawText: string) => {
      const content = rawText.trim();
      if (!content) return;

      try {
        let current = activeSession;
        if (!current) {
          current = await client.createSession({
            mode: modeRef.current,
            title: content.slice(0, 56),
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

        setTranscript((prev) => [
          ...prev,
          {
            id: `user-${crypto.randomUUID()}`,
            role: "user",
            mode: current!.mode,
            content,
            tools: [],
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
        });
      } catch (err) {
        setIsRunning(false);
        notify(err instanceof Error ? err.message : "Failed to send message", "error");
      }
    },
    [activeSession, client, modelTier, notify, workspacePath],
  );

  const abortGeneration = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    setIsRunning(false);
    setLiveTps(0);
    setTranscript((prev) =>
      prev.map((m) =>
        m.streaming ? { ...m, streaming: false, completedAtMs: Date.now() } : m,
      ),
    );
    if (sid) {
      await client.abortSession(sid).catch(() => {});
    }
    notify("Generation interrupted", "warn");
  }, [client, notify]);

  const recallMessage = useCallback(
    async (entryIndex: number): Promise<string | null> => {
      const target = transcript[entryIndex];
      if (!target || target.role !== "user") return null;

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
    setModelTier,
    transcript,
    sessionDiffs,
    selectedDiffPath,
    setSelectedDiffPath,
    pendingApprovals,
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
  };
}
