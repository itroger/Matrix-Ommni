import { useRenderer } from "@opentui/solid";
import type { SyntaxStyle } from "@opentui/core";
import {
  activeStreamToTranscriptEntry,
  type ChatWorkspaceSkillSummary,
  cliOmniReduceOptions,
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
  OpenCodeCommandInfo,
  OpenCodeFsEntry,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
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
  opencodeCommands: () => OpenCodeCommandInfo[];
  opencodeSkills: () => OpenCodeSkillInfo[];
  opencodeReferences: () => OpenCodeReferenceInfo[];
  chatSkills: () => ChatWorkspaceSkillSummary[];
  refreshStatus: () => Promise<void>;
  activateSkill: (skillIdOrName: string, resume?: boolean) => Promise<void>;
  findWorkspaceFiles: (query: string) => Promise<OpenCodeFsEntry[]>;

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
  const [opencodeCommands, setOpencodeCommands] = createSignal<OpenCodeCommandInfo[]>([]);
  const [opencodeSkills, setOpencodeSkills] = createSignal<OpenCodeSkillInfo[]>([]);
  const [opencodeReferences, setOpencodeReferences] = createSignal<OpenCodeReferenceInfo[]>([]);
  const [chatSkills, setChatSkills] = createSignal<ChatWorkspaceSkillSummary[]>([]);

  const streamMetrics: OmniStreamMetrics = { startMs: 0, chars: 0 };
  const snapshotCutoff = new Map<string, number>();
  let selectSeq = 0;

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
    // Both chat and code boot with the default (first "primary") model;
    // "fast" is only a lighter-weight picker option.
    const primary = models.find((m) => m.role === "primary")?.id;
    const fast = models.find((m) => m.role === "fast")?.id;
    return (primary ?? fast) ?? models[0]?.id;
  });
  const localModelId = createMemo(
    () => localModelByMode()[mode()] ?? defaultLocalModelId(),
  );

  const setModelSelection = (tier: ModelTier, modelId?: string) => {
    const targetMode = mode();
    setModelTierByMode((prev) => ({ ...prev, [targetMode]: tier }));
    if (tier === "local" && modelId) {
      setLocalModelByMode((prev) => ({ ...prev, [targetMode]: modelId }));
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
    const workspace = activeSession()?.workspacePath ?? props.options.directory;
    const isCode = mode() === "code";
    const [h, tools, approvals, commands, skills, references, chatWorkspaceSkills] =
      await Promise.all([
        props.client.getHealth().catch(() => null),
        isCode
          ? props.client
              .listOpenCodeMCP(workspace)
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
        isCode ? props.client.listOpenCodeCommands(workspace).catch(() => []) : Promise.resolve([]),
        isCode ? props.client.listOpenCodeSkills(workspace).catch(() => []) : Promise.resolve([]),
        isCode ? props.client.listOpenCodeReferences(workspace).catch(() => []) : Promise.resolve([]),
        !isCode ? props.client.listChatWorkspaceSkills().catch(() => []) : Promise.resolve([]),
      ]);
    if (h) setHealth(h);
    setPendingApprovals(approvals);
    if (mode() === (isCode ? "code" : "chat")) {
      setMcpTools(tools);
      if (isCode) {
        setOpencodeCommands(commands);
        setOpencodeSkills(skills);
        setOpencodeReferences(references);
      } else {
        setChatSkills(chatWorkspaceSkills);
      }
    }
  };

  const ensureCodeSession = async (title: string): Promise<Session> => {
    let current = activeSession();
    if (!current) {
      current = await props.client.createSession({
        mode: "code",
        title: title.slice(0, 56),
        workspacePath: props.options.directory,
        modelTier: modelTier(),
      });
      setActiveSession(current);
      setSessions((prev) => [current!, ...prev]);
    }
    return current;
  };

  const activateSkill = async (skillIdOrName: string, resume = false) => {
    if (mode() !== "code") {
      showNotice("Skill 仅在 Code 模式下可用", "warn");
      return;
    }
    const target =
      opencodeSkills().find((s) => s.id === skillIdOrName || s.name === skillIdOrName) ?? null;
    const skillId = target?.id ?? skillIdOrName;
    try {
      const current = await ensureCodeSession(`[skill] ${target?.name ?? skillId}`);
      setRoute("session");
      if (resume) setIsRunning(true);
      await props.client.activateSessionSkill(current.id, {
        id: skillId,
        resume,
        platform: "cli",
        modelTier: modelTier(),
        ...(modelTier() === "local" && localModelId() ? { localModelId: localModelId() } : {}),
      });
      showNotice(
        resume
          ? `已激活并续跑 Skill: ${target?.name ?? skillId}`
          : `已激活 Skill: ${target?.name ?? skillId}`,
        "success",
      );
    } catch (err) {
      if (resume) setIsRunning(false);
      showNotice(err instanceof Error ? err.message : "Skill 激活失败", "error");
    }
  };

  const findWorkspaceFiles = async (query: string): Promise<OpenCodeFsEntry[]> => {
    if (mode() !== "code") return [];
    const workspace = activeSession()?.workspacePath ?? props.options.directory;
    try {
      if (!query.trim()) {
        return await props.client.listOpenCodeFiles({ workspacePath: workspace });
      }
      return await props.client.findOpenCodeFiles({
        query: query.trim(),
        limit: 12,
        workspacePath: workspace,
      });
    } catch {
      return [];
    }
  };

  const runOpenCodeCommand = async (
    name: string,
    text: string,
    attachments?: ChatAttachment[],
  ) => {
    let localUserId: string | null = null;
    const displayContent = text.trim() ? `/${name} ${text}` : `/${name}`;
    try {
      const current = await ensureCodeSession(displayContent);
      setRoute("session");
      localUserId = `user-${crypto.randomUUID()}`;
      setTranscript((prev) => [
        ...prev,
        {
          id: localUserId!,
          role: "user" as const,
          mode: current.mode,
          content: displayContent,
          tools: [],
          parts: [],
          diffs: [],
          streaming: false,
          pending: true,
          createdAt: new Date().toISOString(),
        },
      ]);
      setIsRunning(true);
      const { messageId } = await props.client.runSessionCommand(current.id, {
        name,
        text,
        platform: "cli",
        modelTier: modelTier(),
        ...(modelTier() === "local" && localModelId() ? { localModelId: localModelId() } : {}),
        ...(attachments?.length ? { attachments } : {}),
      });
      if (activeSession()?.id !== current.id) return;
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
      if (localUserId) {
        setTranscript((prev) => prev.filter((entry) => entry.id !== localUserId));
      }
      if (pendingTurns() === 0 && !transcript().some((entry) => entry.streaming)) {
        setIsRunning(false);
      }
      showNotice(err instanceof Error ? err.message : `执行 /${name} 失败`, "error");
    }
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
    const seq = ++selectSeq;
    try {
      const { session, messages, activeStream, queuedTurns } = await props.client.getSession(sessionId);
      if (seq !== selectSeq) return;
      // A pending OpenCode question can outlive a CLI restart or an SSE
      // reconnect; re-fetch it so the FormPrompt resurfaces instead of the
      // turn hanging forever waiting for an answer nobody can give.
      const forms = await props.client.listForms(sessionId).catch(() => [] as FormRequest[]);
      if (seq !== selectSeq) return;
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
      if (seq !== selectSeq) return;
      showNotice(err instanceof Error ? err.message : "Failed to load session", "error");
    }
  };

  const startFreshSession = (title?: string) => {
    selectSeq += 1;
    snapshotCutoff.clear();
    setActiveSession(null);
    setTranscript([]);
    setSessionDiffs([]);
    setPendingForms([]);
    setPendingTurns(0);
    setLiveTps(0);
    setIsRunning(false);
    setRoute("home");
    if (title) {
      showNotice(`Ready for new session: ${title}`, "info");
    }
  };

  const switchMode = async (nextMode: InteractionMode) => {
    if (nextMode === mode()) return;
    selectSeq += 1;
    snapshotCutoff.clear();
    setMode(nextMode);
    // Strict Chat/Code isolation: switching mode enters a clean new conversation page in target mode
    setActiveSession(null);
    setTranscript([]);
    setSessionDiffs([]);
    setPendingForms([]);
    setPendingTurns(0);
    setLiveTps(0);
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
      case "skill":
      case "skills": {
        if (mode() === "chat") {
          if (!arg) {
            const list = chatSkills();
            if (list.length === 0) {
              showNotice("当前 Chat 工作区未发现 Skill", "info");
            } else {
              showNotice(
                `Chat Skills (${list.length}): ${list.map((s) => `${s.name} [${s.source}]`).join(", ")}`,
                "info",
                "Chat Workspace Skills",
              );
            }
            return true;
          }
          // Let `/skill <name> [prompt]` flow through to submitPrompt so
          // MastraChatEngine resolves the referenced Chat Workspace skill.
          return false;
        }
        if (!arg) {
          const list = opencodeSkills();
          if (list.length === 0) {
            showNotice("当前工作区未发现 OpenCode Skill", "info");
          } else {
            showNotice(
              `Skills (${list.length}): ${list.map((s) => s.name).join(", ")}`,
              "info",
              "OpenCode Skills",
            );
          }
          return true;
        }
        const tokens = arg.split(/\s+/);
        const resume = tokens.includes("--resume");
        const target = tokens.find((tok) => tok !== "--resume") ?? "";
        if (target) await activateSkill(target, resume);
        return true;
      }
      case "refs":
      case "references": {
        if (mode() !== "code") {
          showNotice("References 仅在 Code 模式下可用", "warn");
          return true;
        }
        const refs = opencodeReferences();
        if (refs.length === 0) {
          showNotice("当前工作区未配置 OpenCode References", "info");
        } else {
          showNotice(
            `References (${refs.length}): ${refs.map((r) => r.name).join(", ")}`,
            "info",
            "OpenCode References",
          );
        }
        return true;
      }
      case "stop":
      case "abort":
      case "interrupt":
        await interruptActiveSession();
        return true;
      default: {
        if (mode() === "code" && opencodeCommands().some((c) => c.name === cmd)) {
          await runOpenCodeCommand(cmd, arg);
          return true;
        }
        showNotice(`Unknown command: /${cmd}`, "warn");
        return true;
      }
    }
  };

  const submitPrompt = async (rawText: string, attachments?: ChatAttachment[]) => {
    const text = rawText.trim();
    if (!text && !attachments?.length) return;

    setPromptHistory((prev) => [text, ...prev.filter((h) => h !== text)].slice(0, 50));

    if (await handleSlashCommand(text)) {
      return;
    }

    let localUserId: string | null = null;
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

      localUserId = `user-${crypto.randomUUID()}`;
      setTranscript((prev) => [
        ...prev,
        {
          id: localUserId!,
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
        ...(attachments?.length ? { attachments } : {}),
      });
      if (activeSession()?.id !== current.id) return;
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
      if (localUserId) {
        setTranscript((prev) => prev.filter((entry) => entry.id !== localUserId));
      }
      if (pendingTurns() === 0 && !transcript().some((entry) => entry.streaming)) {
        setIsRunning(false);
      }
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
    opencodeCommands,
    opencodeSkills,
    opencodeReferences,
    chatSkills,
    refreshStatus,
    activateSkill,
    findWorkspaceFiles,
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
