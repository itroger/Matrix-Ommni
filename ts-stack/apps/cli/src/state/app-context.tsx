import { useRenderer } from "@opentui/solid";
import type { SyntaxStyle } from "@opentui/core";
import {
  activeStreamToTranscriptEntry,
  cliOmniReduceOptions,
  type CloudCatalogModel,
  type ConnectionState,
  dedupeDiffs,
  finalizeRunningParts,
  type HealthStatus,
  mapPersistedMessages,
  type MCPToolSummary,
  OmniClient,
  type OmniStreamMetrics,
  queuedTurnsToTranscriptEntries,
  reduceOmniEvent,
  type ToolCallItem,
  type TranscriptEntry,
} from "@matrix-agent/client-sdk";
import type {
  ApprovalDecision,
  ApprovalRequest,
  ChatAttachment,
  CodeDiffPayload,
  FormRequest,
  InteractionMode,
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
import { loadChatAttachments } from "../attachments.ts";

export type AppRoute = "home" | "session";
export type ActiveModal = "none" | "command" | "sessions" | "tiers" | "themes" | "status" | "help";

export interface NoticeMessage {
  id: string;
  level: "info" | "success" | "warn" | "error";
  title?: string;
  text: string;
}

// Shared transcript/tool types now live in @matrix-agent/client-sdk; the
// aliases below keep the historical import surface (`state/app-context.tsx`)
// stable for TUI components.
export type { ToolCallItem, TranscriptEntry };

export interface ContextUsageSummary {
  usedTokens: number;
  inputTokens: number;
  outputTokens: number;
  contextLimit: number;
  percent: number;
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
  setModelTier: (tier: ModelTier) => void;
  localModels: () => Array<{ id: string; role: "primary" | "fast" }>;
  localModelId: () => string | undefined;
  /** Full cloud chat catalog (OpenCode Go Zen) for explicit selection. */
  cloudModels: () => CloudCatalogModel[];
  /** Explicitly selected cloud model id (undefined → provider default). */
  cloudModelId: () => string | undefined;
  setModelSelection: (tier: ModelTier, modelId?: string) => void;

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
  /** OpenCode question forms awaiting an answer in the active session. */
  pendingForms: () => FormRequest[];
  replyForm: (
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ) => Promise<void>;
  cancelForm: (formId: string, message?: string) => Promise<void>;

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
  const [activeModal, setActiveModal] = createSignal<ActiveModal>("none");
  const [themeId, setThemeId] = createSignal<string>(initialThemeId);
  const [mode, setMode] = createSignal<InteractionMode>(props.options.mode);
  const [modelTierByMode, setModelTierByMode] = createSignal<Record<InteractionMode, ModelTier>>({
    chat: props.options.modelTier,
    code: props.options.modelTier,
  });
  const [localModelByMode, setLocalModelByMode] = createSignal<
    Record<InteractionMode, string | undefined>
  >({ chat: undefined, code: undefined });
  const [cloudModelByMode, setCloudModelByMode] = createSignal<
    Record<InteractionMode, string | undefined>
  >({ chat: undefined, code: undefined });
  const [cloudModels, setCloudModels] = createSignal<CloudCatalogModel[]>([]);

  const [sessions, setSessions] = createSignal<Session[]>([]);
  const [activeSession, setActiveSession] = createSignal<Session | null>(null);
  const [transcript, setTranscript] = createSignal<TranscriptEntry[]>([]);
  const [sessionDiffs, setSessionDiffs] = createSignal<CodeDiffPayload[]>([]);
  const [pendingApprovals, setPendingApprovals] = createSignal<ApprovalRequest[]>([]);
  const [pendingForms, setPendingForms] = createSignal<FormRequest[]>([]);

  const [isRunning, setIsRunning] = createSignal(false);
  const [pendingTurns, setPendingTurns] = createSignal(0);
  const [liveTps, setLiveTps] = createSignal(0);
  const [connectionState, setConnectionState] = createSignal<ConnectionState>("idle");
  const [health, setHealth] = createSignal<HealthStatus | null>(null);
  const [mcpTools, setMcpTools] = createSignal<MCPToolSummary[]>([]);

  const streamMetrics: OmniStreamMetrics = { startMs: 0, chars: 0 };
  const snapshotCutoff = new Map<string, number>();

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

  const modelTier = createMemo<ModelTier>(() => modelTierByMode()[mode()]);

  const localModels = createMemo(() => health()?.services.mlxModels ?? []);
  const defaultLocalModelId = createMemo(() => {
    const models = localModels();
    const fast = models.find((m) => m.role === "fast")?.id;
    const primary = models.find((m) => m.role === "primary")?.id;
    return (mode() === "code" ? (primary ?? fast) : (fast ?? primary)) ?? models[0]?.id;
  });
  const localModelId = createMemo(
    () => localModelByMode()[mode()] ?? defaultLocalModelId(),
  );
  const cloudModelId = createMemo(() => cloudModelByMode()[mode()] ?? undefined);

  const setModelSelection = (tier: ModelTier, modelId?: string) => {
    const targetMode = mode();
    setModelTierByMode((prev) => ({ ...prev, [targetMode]: tier }));
    if (tier === "local" && modelId) {
      setLocalModelByMode((prev) => ({ ...prev, [targetMode]: modelId }));
    }
    if ((tier === "cloud-fast" || tier === "cloud-reasoning") && modelId) {
      setCloudModelByMode((prev) => ({ ...prev, [targetMode]: modelId }));
    }
    showNotice(
      modelId ? `Model set to ${modelId}` : `Model tier set to ${tier}`,
      "info",
    );
  };

  const setModelTier = (tier: ModelTier) => {
    setModelTierByMode((prev) => ({ ...prev, [mode()]: tier }));
    showNotice(`Model tier set to ${tier}`, "info");
  };

  const toggleSidebar = () => setSidebarOpen((v) => !v);
  const toggleToolDetails = () => {
    setShowToolDetails((v) => !v);
    showNotice(showToolDetails() ? "Tool details expanded" : "Tool details collapsed", "info");
  };

  const applyOmniEvent = (event: OmniSSEEvent, currentSid: string | null) => {
    const result = reduceOmniEvent(
      {
        transcript: transcript(),
        sessionDiffs: sessionDiffs(),
        pendingApprovals: pendingApprovals(),
        pendingForms: pendingForms(),
        isRunning: isRunning(),
        pendingTurns: pendingTurns(),
        liveTps: liveTps(),
        sessions: sessions(),
        activeSession: activeSession(),
        mode: mode(),
      },
      event,
      {
        currentSessionId: currentSid,
        mode: mode(),
        metrics: streamMetrics,
        snapshotCutoff,
        options: cliOmniReduceOptions,
      },
    );

    const patch = result.state;
    if (patch.transcript !== undefined) setTranscript(patch.transcript);
    if (patch.sessionDiffs !== undefined) setSessionDiffs(patch.sessionDiffs);
    if (patch.pendingApprovals !== undefined) setPendingApprovals(patch.pendingApprovals);
    if (patch.pendingForms !== undefined) setPendingForms(patch.pendingForms);
    if (patch.isRunning !== undefined) setIsRunning(patch.isRunning);
    if (patch.pendingTurns !== undefined) setPendingTurns(patch.pendingTurns);
    if (patch.liveTps !== undefined) setLiveTps(patch.liveTps);
    if (patch.sessions !== undefined) setSessions(patch.sessions);
    if (patch.activeSession !== undefined) setActiveSession(patch.activeSession);
    if (patch.mode !== undefined) setMode(patch.mode);

    for (const effect of result.effects) {
      switch (effect.kind) {
        case "approval-requested":
          showNotice(`Approval required: ${effect.toolName}`, "warn", "Permission Gate");
          break;
        case "form-requested":
          // The FormPrompt component takes over the composer area until the
          // question is answered or cancelled; the notice draws attention to it.
          showNotice(`OpenCode question: ${effect.title}`, "warn", "Question");
          break;
        case "mode-switched":
          showNotice(
            `Switched ${effect.from.toUpperCase()} → ${effect.to.toUpperCase()} (${effect.bridgedMemoryCount} memories synced)`,
            "success",
            "Dual-Core Switch",
          );
          break;
        case "stream-error":
          showNotice(effect.message, "error", effect.code);
          break;
      }
    }

    if (event.type === "message.completed") {
      renderer.requestRender();
    }
  };

  /**
   * Events the CLI applies regardless of the open session, mirroring the Web
   * client's `GLOBAL_OMNI_EVENT_TYPES`. Approval requests are answered by id
   * through a session-independent API, and `session.updated` keeps the sidebar
   * session list fresh for every session (the reducer only patches
   * `activeSession` when the ids match). Forms are NOT included: a question
   * belongs to the session that requested it.
   */
  const GLOBAL_OMNI_EVENT_TYPES: ReadonlySet<string> = new Set([
    "approval.requested",
    "approval.resolved",
    "session.updated",
  ]);

  const handleSSEEvent = (event: OmniSSEEvent) => {
    const currentSid = activeSessionId();

    if (GLOBAL_OMNI_EVENT_TYPES.has(event.type)) {
      applyOmniEvent(event, currentSid);
      return;
    }

    // Strictly ignore per-session streaming events unless they belong to the
    // currently open session. When currentSid is null (home / fresh state)
    // events from other clients (Web, macOS) must not leak into the CLI.
    if (!currentSid || event.sessionId !== currentSid) {
      return;
    }

    applyOmniEvent(event, currentSid);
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
    const [h, tools, approvals, models] = await Promise.all([
      props.client.getHealth().catch(() => null),
      mode() === "code"
        ? props.client
            .listOpenCodeMCP()
            .then((servers): MCPToolSummary[] =>
              servers.map((server) => ({
                name: server.title || server.name,
                serverId: server.name,
                description: `OpenCode MCP · ${server.status}`,
                riskLevel: "low",
                inputSchema: {},
              })),
            )
            .catch(() => [])
        : props.client.listMCPTools().catch(() => []),
      props.client.listPendingApprovals().catch(() => []),
      props.client
        .getModels(mode())
        .then((catalog) => catalog.cloudModels ?? [])
        .catch(() => null),
    ]);
    if (h) setHealth(h);
    setMcpTools(tools);
    setPendingApprovals(approvals);
    if (models) setCloudModels(models);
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
      const { session, messages, activeStream, queuedTurns } = await props.client.getSession(sessionId);
      // A pending OpenCode question can outlive a CLI restart or an SSE
      // reconnect; re-fetch it so the FormPrompt resurfaces instead of the
      // turn hanging forever waiting for an answer nobody can give.
      const forms = await props.client.listForms(sessionId).catch(() => [] as FormRequest[]);
      setPendingForms(forms);
      setActiveSession(session);
      setMode(session.mode);
      setModelTierByMode((prev) => ({ ...prev, [session.mode]: session.modelTier }));
      snapshotCutoff.clear();
      const mapped = mapPersistedMessages(messages);
      // Turns still queued behind the active one have no DB row yet: rebuild
      // their optimistic bubbles so a reconnect does not swallow the prompt.
      const queuedEntries = queuedTurnsToTranscriptEntries(queuedTurns ?? [], session.mode);
      setPendingTurns(queuedEntries.length);

      if (activeStream && !mapped.some((m) => m.id === activeStream.messageId)) {
        const startedAtMs = Date.parse(activeStream.startedAt) || Date.now();
        streamMetrics.startMs = startedAtMs;
        streamMetrics.chars = activeStream.content.length + activeStream.reasoning.length;
        snapshotCutoff.set(
          activeStream.messageId,
          Date.parse(activeStream.updatedAt) || Date.now(),
        );
        mapped.push(activeStreamToTranscriptEntry(activeStream));
        mapped.push(...queuedEntries);
        setTranscript(mapped);
        setIsRunning(true);
      } else {
        mapped.push(...queuedEntries);
        setTranscript(mapped);
        setIsRunning(queuedEntries.length > 0);
        setLiveTps(0);
      }

      // Newest turn first so a file's latest patch wins in the sidebar.
      setSessionDiffs(dedupeDiffs([...mapped].reverse().flatMap((entry) => entry.diffs)));
      setRoute("session");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to load session", "error");
    }
  };

  const startFreshSession = (title?: string) => {
    setActiveSession(null);
    setTranscript([]);
    setSessionDiffs([]);
    setPendingForms([]);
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
    setPendingForms([]);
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

  const replyForm = async (
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ) => {
    const form = pendingForms().find((f) => f.id === formId);
    if (!form) return;
    try {
      await props.client.replyForm(form.sessionId, formId, answer);
      setPendingForms((prev) => prev.filter((f) => f.id !== formId));
      showNotice("Question answered", "success");
    } catch (err) {
      showNotice(err instanceof Error ? err.message : "Failed to submit answer", "error");
    }
  };

  const cancelForm = async (formId: string, message?: string) => {
    const form = pendingForms().find((f) => f.id === formId);
    if (!form) return;
    try {
      // The form may already have been resolved server-side; the local
      // removal below is authoritative for the CLI either way.
      await props.client.cancelForm(form.sessionId, formId, message).catch(() => {});
    } finally {
      setPendingForms((prev) => prev.filter((f) => f.id !== formId));
    }
    showNotice("Question cancelled", "warn");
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
        if (arg === "local" || arg === "cloud-fast" || arg === "cloud-reasoning") {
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

  const submitPrompt = async (rawText: string, attachments?: ChatAttachment[]) => {
    const text = rawText.trim();
    if (!text && !attachments?.length) return;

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

      const localUserId = `user-${crypto.randomUUID()}`;
      setTranscript((prev) => [
        ...prev,
        {
          id: localUserId,
          role: "user" as const,
          mode: current!.mode,
          content: text || "请查看附件。",
          tools: [],
          parts: [],
          diffs: [],
          streaming: false,
          // No DB row yet: the server persists the user message only when the
          // turn actually starts executing (it may be queued, HTTP 202).
          pending: true,
          createdAt: new Date().toISOString(),
        },
      ]);

      setIsRunning(true);
      const { messageId } = await props.client.sendMessage(current.id, {
        content: text || "请查看附件。",
        platform: "cli",
        modelTier: modelTier(),
        ...(modelTier() === "local" && localModelId() ? { localModelId: localModelId() } : {}),
        ...((modelTier() === "cloud-fast" || modelTier() === "cloud-reasoning") &&
        cloudModelId()
          ? { cloudModelId: cloudModelId() }
          : {}),
        ...(attachments?.length ? { attachments } : {}),
      });
      // Tag the optimistic bubble with the turn's reserved id so SSE
      // turn.queued/turn.started/turn.queue.cleared events can reconcile it.
      // If the queued echo already arrived over SSE (it raced the 202
      // response), drop the local duplicate instead.
      const echoedQueued = transcript().some((entry) => entry.id === `queued-${messageId}`);
      setTranscript((prev) =>
        echoedQueued
          ? prev.filter((entry) => entry.id !== localUserId)
          : prev.map((entry) =>
              entry.id === localUserId
                ? { ...entry, turnMessageId: messageId, pending: true }
                : entry,
            ),
      );
    } catch (err) {
      setIsRunning(false);
      showNotice(err instanceof Error ? err.message : "Failed to send message", "error");
    }
  };

  const interruptActiveSession = async () => {
    const sid = activeSessionId();
    setIsRunning(false);
    setPendingTurns(0);
    setLiveTps(0);
    const completedAtMs = Date.now();
    // Queued turns are dropped server-side by the abort and their user
    // messages are never persisted: remove their optimistic bubbles now (the
    // follow-up turn.queue.cleared SSE event is the authoritative cleanup).
    setTranscript((prev) =>
      prev
        .filter((entry) => !(entry.role === "user" && entry.pending))
        .map((m) =>
          m.streaming
            ? {
                ...m,
                streaming: false,
                interrupted: true,
                completedAtMs,
                tools: m.tools.map((tool) =>
                  tool.status === "running"
                    ? {
                        ...tool,
                        status: "error" as const,
                        result: tool.result ?? "用户已中断，未收到工具结果",
                        completedAtMs,
                      }
                    : tool,
                ),
                parts: finalizeRunningParts(
                  m.parts,
                  "用户已中断，未收到工具结果",
                  completedAtMs,
                ),
              }
            : m,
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
      void loadChatAttachments(props.options.attachments).then((attachments) =>
        submitPrompt(props.options.initialPrompt!, attachments),
      );
    }
  });

  createEffect(() => {
    renderer.setBackgroundColor(theme().bg);
  });

  // Keep the MCP list aligned with the active engine (OpenCode vs Matrix Chat).
  createEffect(() => {
    mode();
    void refreshStatus();
  });

  // A reconnect can miss tool/reasoning events that are no longer in the replay
  // ring; re-fetch the active session snapshot once the stream is healthy again.
  let lastConnectionState: ConnectionState = "idle";
  createEffect(() => {
    const state = connectionState();
    if (state === "connected" && lastConnectionState === "reconnecting") {
      const sessionId = activeSession()?.id;
      if (sessionId) void selectSession(sessionId);
    }
    lastConnectionState = state;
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
    setModelTier,
    localModels,
    localModelId,
    cloudModels,
    cloudModelId,
    setModelSelection,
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
    pendingForms,
    replyForm,
    cancelForm,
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
