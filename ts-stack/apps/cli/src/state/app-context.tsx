import { useRenderer } from "@opentui/solid";
import type { SyntaxStyle } from "@opentui/core";
import {
  type ConnectionState,
  type HealthStatus,
  type MCPToolSummary,
  OmniClient,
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
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  type JSX,
  onCleanup,
  onMount,
  useContext,
} from "solid-js";
import type { CliOptions } from "../cli-args.ts";
import {
  createThemeSyntaxStyle,
  DEFAULT_THEME_ID,
  resolveModeColor,
  THEMES,
  type ThemePalette,
} from "../theme.ts";

export type AppRoute = "home" | "session";
export type ActiveModal = "none" | "command" | "sessions" | "tiers" | "themes" | "status" | "help";

export interface NoticeMessage {
  id: string;
  level: "info" | "success" | "warn" | "error";
  title?: string;
  text: string;
}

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

export interface ContextUsageSummary {
  usedTokens: number;
  inputTokens: number;
  outputTokens: number;
  contextLimit: number;
  percent: number;
}

export interface TranscriptEntry {
  id: string;
  role: "user" | "assistant" | "system";
  mode: InteractionMode;
  engine?: EngineKind;
  modelId?: string;
  content: string;
  reasoning?: string;
  tools: ToolCallItem[];
  diffs: CodeDiffPayload[];
  streaming: boolean;
  usage?: { promptTokens: number; completionTokens: number };
  error?: string;
  createdAt: string;
  startedAtMs?: number;
  completedAtMs?: number;
}

export interface AppContextValue {
  client: OmniClient;
  options: CliOptions;

  route: () => AppRoute;
  setRoute: (r: AppRoute) => void;

  activeModal: () => ActiveModal;
  setActiveModal: (m: ActiveModal) => void;

  themeId: () => string;
  theme: () => ThemePalette;
  setThemeById: (id: string) => void;
  syntaxStyle: () => SyntaxStyle;

  mode: () => InteractionMode;
  activeModeColor: () => string;
  switchMode: (nextMode: InteractionMode) => Promise<void>;
  toggleMode: () => Promise<void>;

  modelTier: () => ModelTier;
  isModelLocked: () => boolean;
  setModelTier: (tier: ModelTier) => void;

  sessions: () => Session[];
  activeSession: () => Session | null;
  activeSessionId: () => string | null;
  refreshSessions: () => Promise<void>;
  selectSession: (sessionId: string) => Promise<void>;
  startFreshSession: (title?: string) => void;

  transcript: () => TranscriptEntry[];
  contextUsage: () => ContextUsageSummary;
  liveTps: () => number;
  sessionDiffs: () => CodeDiffPayload[];
  pendingApprovals: () => ApprovalRequest[];
  replyApproval: (approvalId: string, decision: ApprovalDecision, reason?: string) => Promise<void>;

  isRunning: () => boolean;
  connectionState: () => ConnectionState;
  health: () => HealthStatus | null;
  mcpTools: () => MCPToolSummary[];
  refreshStatus: () => Promise<void>;

  sidebarOpen: () => boolean;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;

  showToolDetails: () => boolean;
  toggleToolDetails: () => void;

  leaderActive: () => boolean;
  activateLeader: () => void;
  cancelLeader: () => void;

  promptHistory: () => string[];
  notice: () => NoticeMessage | null;
  showNotice: (text: string, level?: NoticeMessage["level"], title?: string) => void;

  submitPrompt: (rawText: string) => Promise<void>;
  interruptActiveSession: () => Promise<void>;
  quitApp: () => void;
}

const AppContext = createContext<AppContextValue>();

export function AppProvider(props: {
  client: OmniClient;
  options: CliOptions;
  children: JSX.Element;
}) {
  const renderer = useRenderer();

  const initialThemeId =
    props.options.theme && THEMES[props.options.theme.toLowerCase()]
      ? props.options.theme.toLowerCase()
      : DEFAULT_THEME_ID;

  const [route, setRoute] = createSignal<AppRoute>(props.options.sessionId ? "session" : "home");
  const [activeModal, setActiveModalSignal] = createSignal<ActiveModal>("none");
  const [themeId, setThemeId] = createSignal<string>(initialThemeId);
  const [mode, setMode] = createSignal<InteractionMode>(props.options.mode);
  const [modelTierByMode, setModelTierByMode] = createSignal<Record<InteractionMode, ModelTier>>({
    chat: props.options.modelTier,
    code: props.options.modelTier,
  });

  const [sessions, setSessions] = createSignal<Session[]>([]);
  const [activeSession, setActiveSession] = createSignal<Session | null>(null);
  const [transcript, setTranscript] = createSignal<TranscriptEntry[]>([]);
  const [sessionDiffs, setSessionDiffs] = createSignal<CodeDiffPayload[]>([]);
  const [pendingApprovals, setPendingApprovals] = createSignal<ApprovalRequest[]>([]);

  const [isRunning, setIsRunning] = createSignal(false);
  const [liveTps, setLiveTps] = createSignal(0);
  const [connectionState, setConnectionState] = createSignal<ConnectionState>("idle");
  const [health, setHealth] = createSignal<HealthStatus | null>(null);
  const [mcpTools, setMcpTools] = createSignal<MCPToolSummary[]>([]);

  let streamStartMs = 0;
  let streamCharCount = 0;

  const contextUsage = createMemo<ContextUsageSummary>(() => {
    let inputTokens = 0;
    let outputTokens = 0;
    for (const item of transcript()) {
      if (item.usage) {
        inputTokens += item.usage.promptTokens;
        outputTokens += item.usage.completionTokens;
      } else if (item.content) {
        const approx = Math.ceil(item.content.length / 4);
        if (item.role === "user") inputTokens += approx;
        else if (item.role === "assistant") outputTokens += approx;
      }
    }
    const usedTokens = inputTokens + outputTokens;
    const contextLimit = 128_000;
    const percent = Math.min(100, (usedTokens / contextLimit) * 100);
    return { usedTokens, inputTokens, outputTokens, contextLimit, percent };
  });

  const [sidebarOpen, setSidebarOpen] = createSignal(true);
  const [showToolDetails, setShowToolDetails] = createSignal(false);
  const [leaderActive, setLeaderActive] = createSignal(false);
  const [promptHistory, setPromptHistory] = createSignal<string[]>([]);
  const [notice, setNotice] = createSignal<NoticeMessage | null>(null);

  const theme = createMemo(() => THEMES[themeId()] ?? THEMES[DEFAULT_THEME_ID]!);
  const activeModeColor = createMemo(() => resolveModeColor(theme(), mode()));
  const activeSessionId = createMemo(() => activeSession()?.id ?? null);

  const syntaxStyle = createMemo(() => createThemeSyntaxStyle(renderer, theme()));

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let leaderTimer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeSSE: (() => void) | undefined;

  const showNotice = (text: string, level: NoticeMessage["level"] = "info", title?: string) => {
    if (noticeTimer) clearTimeout(noticeTimer);
    setNotice({ id: crypto.randomUUID(), level, title, text });
    noticeTimer = setTimeout(() => setNotice(null), 3500);
  };

  const activateLeader = () => {
    if (leaderTimer) clearTimeout(leaderTimer);
    setLeaderActive(true);
    leaderTimer = setTimeout(() => setLeaderActive(false), 1800);
  };

  const cancelLeader = () => {
    if (leaderTimer) clearTimeout(leaderTimer);
    setLeaderActive(false);
  };

  const setThemeById = (id: string) => {
    const key = id.toLowerCase();
    if (!THEMES[key]) {
      showNotice(`Unknown theme "${id}"`, "warn");
      return;
    }
    setThemeId(key);
    renderer.setBackgroundColor(THEMES[key]!.bg);
    showNotice(`Theme switched to ${THEMES[key]!.name}`, "success");
  };

  const isModelLocked = createMemo(() => transcript().length > 0);
  const modelTier = createMemo<ModelTier>(
    () => activeSession()?.modelTier ?? modelTierByMode()[mode()],
  );

  const setActiveModal = (nextModal: ActiveModal) => {
    if (nextModal === "tiers" && isModelLocked()) {
      showNotice("当前对话已开始，不支持切换模型；请新建对话 (Ctrl+N)", "warn");
      return;
    }
    setActiveModalSignal(nextModal);
  };

  const setModelTier = (tier: ModelTier) => {
    if (isModelLocked()) {
      showNotice("当前对话已开始，不支持切换模型；请新建对话 (Ctrl+N)", "warn");
      return;
    }
    setModelTierByMode((prev) => ({ ...prev, [mode()]: tier }));
    showNotice(`Model tier set to ${tier}`, "info");
  };

  const toggleSidebar = () => setSidebarOpen((v) => !v);
  const toggleToolDetails = () => {
    setShowToolDetails((v) => !v);
    showNotice(showToolDetails() ? "Tool details expanded" : "Tool details collapsed", "info");
  };

  const mapPersistedMessages = (messages: Message[]): TranscriptEntry[] =>
    messages.map((m) => ({
      id: m.id,
      role: m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant",
      mode: m.mode,
      engine: (m.metadata?.engine as EngineKind | undefined) ?? (m.mode === "code" ? "opencode" : "mastra"),
      modelId: m.metadata?.modelId as string | undefined,
      content: m.content,
      tools: [],
      diffs: [],
      streaming: false,
      createdAt: m.createdAt,
    }));

  const handleSSEEvent = (event: OmniSSEEvent) => {
    const currentSid = activeSessionId();

    // Global approval events can arrive for any session
    if (event.type === "approval.requested") {
      setPendingApprovals((prev) => {
        if (prev.some((a) => a.id === event.payload.request.id)) return prev;
        return [...prev, event.payload.request];
      });
      showNotice(`Approval required: ${event.payload.request.toolName}`, "warn", "Permission Gate");
      return;
    }

    if (event.type === "approval.resolved") {
      setPendingApprovals((prev) => prev.filter((a) => a.id !== event.payload.request.id));
      return;
    }

    if (currentSid && event.sessionId !== currentSid && event.sessionId !== "global") {
      return;
    }

    switch (event.type) {
      case "session.updated": {
        const updated = event.payload.session;
        if (updated.id === currentSid) {
          setActiveSession(updated);
          setMode(updated.mode);
        }
        setSessions((prev) => {
          const exists = prev.some((s) => s.id === updated.id);
          return exists ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated, ...prev];
        });
        break;
      }

      case "mode.switched": {
        setMode(event.payload.to);
        const modeLabel = event.payload.to === "code" ? "Code" : "Chat";
        setTranscript((prev) => [
          ...prev,
          {
            id: `sys-mode-${event.eventId}`,
            role: "system",
            mode: event.payload.to,
            content: `Mode switched to ${modeLabel} (${event.payload.bridgedMemoryCount} memories synced)`,
            tools: [],
            diffs: [],
            streaming: false,
            createdAt: event.timestamp,
          },
        ]);
        showNotice(
          `Switched ${event.payload.from.toUpperCase()} → ${event.payload.to.toUpperCase()} (${event.payload.bridgedMemoryCount} memories synced)`,
          "success",
          "Dual-Core Switch",
        );
        break;
      }

      case "message.started": {
        setIsRunning(true);
        streamStartMs = Date.now();
        streamCharCount = 0;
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
              startedAtMs: streamStartMs,
            },
          ];
        });
        break;
      }

      case "message.delta": {
        const { messageId, delta, reasoningDelta } = event.payload;
        streamCharCount += delta.length + (reasoningDelta?.length ?? 0);
        const elapsedSec = Math.max(0.15, (Date.now() - streamStartMs) / 1000);
        setLiveTps(Math.round(((streamCharCount / 4) / elapsedSec) * 10) / 10);
        setTranscript((prev) =>
          prev.map((item) =>
            item.id === messageId
              ? {
                  ...item,
                  content: item.content + delta,
                  reasoning: reasoningDelta ? (item.reasoning ?? "") + reasoningDelta : item.reasoning,
                }
              : item,
          ),
        );
        break;
      }

      case "message.completed": {
        setIsRunning(false);
        setLiveTps(0);
        const completedAtMs = Date.now();
        const { messageId, content, engine, modelId, usage } = event.payload;
        setTranscript((prev) => {
          const exists = prev.some((m) => m.id === messageId);
          if (!exists) {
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
                startedAtMs: streamStartMs || completedAtMs,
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
        renderer.requestRender();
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
                tools: [...last.tools, { callId, engine, toolName, args, status: "running", startedAtMs }],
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
        const diffPayload = event.payload;
        setSessionDiffs((prev) => {
          const filtered = prev.filter((d) => d.filePath !== diffPayload.filePath);
          return [diffPayload, ...filtered];
        });
        setTranscript((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "assistant") {
            return [...prev.slice(0, -1), { ...last, diffs: [...last.diffs, diffPayload] }];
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
              diffs: [diffPayload],
              streaming: false,
              createdAt: event.timestamp,
            },
          ];
        });
        break;
      }

      case "error": {
        setIsRunning(false);
        showNotice(event.payload.message, "error", event.payload.code);
        setTranscript((prev) => {
          const last = prev[prev.length - 1];
          if (last && last.role === "assistant" && last.streaming) {
            return [...prev.slice(0, -1), { ...last, streaming: false, error: event.payload.message }];
          }
          return [
            ...prev,
            {
              id: `err-${crypto.randomUUID()}`,
              role: "assistant",
              mode: mode(),
              engine: mode() === "code" ? "opencode" : "mastra",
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
  };

  // Subscribe to global SSE stream so all sessions, approvals, and cross-device updates flow in real time
  const connectSSE = () => {
    unsubscribeSSE?.();
    unsubscribeSSE = props.client.subscribeEvents(null, {
      onEvent: handleSSEEvent,
      onStateChange: (state) => setConnectionState(state),
      onError: () => {
        // Reconnect state machine handles transient disconnects quietly
      },
    });
  };

  const refreshStatus = async () => {
    const [h, tools, approvals] = await Promise.all([
      props.client.getHealth().catch(() => null),
      props.client.listMCPTools().catch(() => []),
      props.client.listPendingApprovals().catch(() => []),
    ]);
    if (h) setHealth(h);
    setMcpTools(tools);
    setPendingApprovals(approvals);
  };

  const refreshSessions = async () => {
    try {
      const list = await props.client.listSessions();
      setSessions(list);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to list sessions", "error");
    }
  };

  const selectSession = async (sessionId: string) => {
    try {
      const { session, messages } = await props.client.getSession(sessionId);
      setActiveSession(session);
      setMode(session.mode);
      setTranscript(mapPersistedMessages(messages));
      setSessionDiffs([]);
      setIsRunning(false);
      setRoute("session");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to load session", "error");
    }
  };

  const startFreshSession = (title?: string) => {
    setActiveSession(null);
    setTranscript([]);
    setSessionDiffs([]);
    setIsRunning(false);
    setRoute("home");
    if (title) {
      showNotice(`Ready for new session: ${title}`, "info");
    }
  };

  const switchMode = async (nextMode: InteractionMode) => {
    if (nextMode === mode()) return;
    setMode(nextMode);
    // Strict Chat/Code isolation: switching mode enters a clean new conversation page in target mode
    setActiveSession(null);
    setTranscript([]);
    setSessionDiffs([]);
    setIsRunning(false);
    setRoute("home");
    showNotice(
      `Switched to ${nextMode === "code" ? "Code" : "Chat"}`,
      "info",
    );
  };

  const toggleMode = async () => {
    await switchMode(mode() === "chat" ? "code" : "chat");
  };

  const replyApproval = async (
    approvalId: string,
    decision: ApprovalDecision,
    reason?: string,
  ) => {
    try {
      await props.client.submitApprovalDecision(approvalId, {
        decision,
        platform: "cli",
        reason,
      });
      setPendingApprovals((prev) => prev.filter((a) => a.id !== approvalId));
      showNotice(
        decision === "deny" ? "Action denied" : decision === "approve_session" ? "Approved for session" : "Approved once",
        decision === "deny" ? "warn" : "success",
      );
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to submit decision", "error");
    }
  };

  const handleSlashCommand = async (raw: string): Promise<boolean> => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("/")) return false;
    const [cmdToken, ...rest] = trimmed.slice(1).split(/\s+/);
    const cmd = (cmdToken ?? "").toLowerCase();
    const arg = rest.join(" ").trim();

    switch (cmd) {
      case "new":
      case "clear":
        startFreshSession(arg || undefined);
        return true;
      case "sessions":
      case "s":
      case "history":
      case "resume":
        setActiveModal("sessions");
        void refreshSessions();
        return true;
      case "mode":
        if (arg === "chat" || arg === "code") {
          await switchMode(arg);
        } else {
          await toggleMode();
        }
        return true;
      case "chat":
        await switchMode("chat");
        return true;
      case "code":
        await switchMode("code");
        return true;
      case "tier":
      case "model":
      case "models":
      case "m":
        if (arg === "auto" || arg === "local" || arg === "cloud-fast" || arg === "cloud-reasoning") {
          setModelTier(arg);
        } else {
          setActiveModal("tiers");
        }
        return true;
      case "sidebar":
      case "b":
        toggleSidebar();
        return true;
      case "details":
      case "tools":
        toggleToolDetails();
        return true;
      case "theme":
      case "themes":
      case "t":
        if (arg && THEMES[arg.toLowerCase()]) {
          setThemeById(arg);
        } else {
          setActiveModal("themes");
        }
        return true;
      case "home":
        setRoute("home");
        return true;
      case "status":
      case "info":
      case "mcp":
      case "mcps":
        setActiveModal("status");
        void refreshStatus();
        return true;
      case "help":
      case "h":
      case "?":
        setActiveModal("help");
        return true;
      case "quit":
      case "exit":
      case "q":
        quitApp();
        return true;
      case "stop":
      case "abort":
      case "interrupt":
        await interruptActiveSession();
        return true;
      default:
        showNotice(`Unknown command: /${cmd}`, "warn");
        return true;
    }
  };

  const submitPrompt = async (rawText: string) => {
    const text = rawText.trim();
    if (!text) return;

    setPromptHistory((prev) => [text, ...prev.filter((h) => h !== text)].slice(0, 50));

    if (await handleSlashCommand(text)) {
      return;
    }

    try {
      let current = activeSession();
      if (!current) {
        current = await props.client.createSession({
          mode: mode(),
          title: text.slice(0, 56),
          workspacePath: props.options.directory,
          modelTier: modelTier(),
        });
        setActiveSession(current);
        setSessions((prev) => [current!, ...prev]);
      }

      setRoute("session");

      setTranscript((prev) => [
        ...prev,
        {
          id: `user-${crypto.randomUUID()}`,
          role: "user",
          mode: current!.mode,
          content: text,
          tools: [],
          diffs: [],
          streaming: false,
          createdAt: new Date().toISOString(),
        },
      ]);

      setIsRunning(true);
      await props.client.sendMessage(current.id, {
        content: text,
        platform: "cli",
        modelTier: current.modelTier,
      });
    } catch (err) {
      setIsRunning(false);
      showNotice(err instanceof Error ? err.message : "Failed to send message", "error");
    }
  };

  const interruptActiveSession = async () => {
    const sid = activeSessionId();
    setIsRunning(false);
    setLiveTps(0);
    setTranscript((prev) =>
      prev.map((m) =>
        m.streaming ? { ...m, streaming: false, completedAtMs: Date.now() } : m,
      ),
    );
    if (sid) {
      await props.client.abortSession(sid).catch(() => {});
    }
    showNotice("Interrupted active generation", "warn");
  };

  const quitApp = () => {
    unsubscribeSSE?.();
    renderer.destroy();
    process.exit(0);
  };

  onMount(() => {
    connectSSE();
    void refreshStatus();
    void refreshSessions();

    if (props.options.sessionId) {
      void selectSession(props.options.sessionId);
    } else if (props.options.initialPrompt) {
      void submitPrompt(props.options.initialPrompt);
    }
  });

  createEffect(() => {
    renderer.setBackgroundColor(theme().bg);
  });

  onCleanup(() => {
    if (noticeTimer) clearTimeout(noticeTimer);
    if (leaderTimer) clearTimeout(leaderTimer);
    unsubscribeSSE?.();
  });

  const value: AppContextValue = {
    client: props.client,
    options: props.options,
    route,
    setRoute,
    activeModal,
    setActiveModal,
    themeId,
    theme,
    setThemeById,
    syntaxStyle,
    mode,
    activeModeColor,
    switchMode,
    toggleMode,
    modelTier,
    isModelLocked,
    setModelTier,
    sessions,
    activeSession,
    activeSessionId,
    refreshSessions,
    selectSession,
    startFreshSession,
    transcript,
    contextUsage,
    liveTps,
    sessionDiffs,
    pendingApprovals,
    replyApproval,
    isRunning,
    connectionState,
    health,
    mcpTools,
    refreshStatus,
    sidebarOpen,
    setSidebarOpen,
    toggleSidebar,
    showToolDetails,
    toggleToolDetails,
    leaderActive,
    activateLeader,
    cancelLeader,
    promptHistory,
    notice,
    showNotice,
    submitPrompt,
    interruptActiveSession,
    quitApp,
  };

  return <AppContext.Provider value={value}>{props.children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
