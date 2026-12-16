import { useRenderer } from "@opentui/solid";
import type { SyntaxStyle } from "@opentui/core";
import {
  activeStreamToTranscriptEntry,
  type ChatWorkspaceSkillSummary,
  type ConnectionState,
  dedupeDiffs,
  type FailedRequestSnapshot,
  finalizeRunningParts,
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
  OmniHealthStatus,
  OmniSSEEvent,
  OpenCodeCommandInfo,
  PromptContext,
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

import type {
  ActiveModal,
  AppContextValue,
  AppRoute,
  ContextUsageSummary,
  NoticeMessage,
} from "./context-types.ts";

export type {
  ActiveModal,
  AppContextValue,
  AppRoute,
  ContextUsageSummary,
  NoticeMessage,
} from "./context-types.ts";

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
  const [health, setHealth] = createSignal<OmniHealthStatus | null>(null);
  const [mcpTools, setMcpTools] = createSignal<MCPToolSummary[]>([]);
  const [projectCommands, setProjectCommands] = createSignal<OpenCodeCommandInfo[]>([]);
  const [projectSkills, setProjectSkills] = createSignal<OpenCodeSkillInfo[]>([]);
  const [projectReferences, setProjectReferences] = createSignal<OpenCodeReferenceInfo[]>([]);
  const [chatSkills, setChatSkills] = createSignal<ChatWorkspaceSkillSummary[]>([]);

  const streamMetrics: OmniStreamMetrics = { startMs: 0, chars: 0 };
  const snapshotCutoff = new Map<string, number>();
  /**
   * Idempotency keys of failed sends, keyed by session + original message id.
   * Only an explicit retry of that same message reuses its key; a new logical
   * request with identical content gets a fresh key.
   */
  const failedSendRequestIds = new Map<string, string>();
  const failedSendMessageKey = (sessionId: string, messageId: string): string =>
    `${sessionId}\u0000${messageId}`;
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
    const [h, tools, approvals, commands, skills, references, chatWorkspaceSkills] =
      await Promise.all([
        props.client.getHealth().catch(() => null),
        props.client.listMCPTools().catch(() => []),
        props.client.listPendingApprovals().catch(() => []),
        props.client.listProjectCommands(workspace).catch(() => []),
        props.client.listProjectSkills(workspace).catch(() => []),
        props.client.listProjectReferences(workspace).catch(() => []),
        props.client.listChatWorkspaceSkills().catch(() => []),
      ]);
    if (h) setHealth(h);
    setPendingApprovals(approvals);
    if ((activeSession()?.workspacePath ?? props.options.directory) === workspace) {
      setMcpTools(tools);
      setProjectCommands(commands);
      setProjectSkills(skills);
      setProjectReferences(references);
      setChatSkills(chatWorkspaceSkills);
    }
  };

  const findWorkspaceFiles = async (query: string): Promise<OpenCodeFsEntry[]> => {
    const workspace = activeSession()?.workspacePath ?? props.options.directory;
    try {
      if (!query.trim()) {
        return await props.client.listProjectFiles({ workspacePath: workspace });
      }
      return await props.client.findProjectFiles({
        query: query.trim(),
        limit: 12,
        workspacePath: workspace,
      });
    } catch {
      return [];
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
      case "chat":
      case "code":
        if (arg) return false;
        showNotice("请在 /chat 或 /code 后输入本次任务", "info");
        return true;
      case "tier":
      case "model":
      case "models":
      case "m":
        if (arg === "local" || arg === "cloud-fast") {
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
        if (arg) return false;
        const names = [...new Set([...chatSkills(), ...projectSkills()].map(s => s.name))];
        showNotice(names.join(", ") || "当前工作区未发现技能", "info", "Matrix Skills");
        return true;
      }
      case "refs":
      case "references": {
        const refs = projectReferences();
        if (refs.length === 0) {
          showNotice("当前工作区未配置 Matrix References", "info");
        } else {
          showNotice(
            `References (${refs.length}): ${refs.map((r) => r.name).join(", ")}`,
            "info",
            "Matrix References",
          );
        }
        return true;
      }
      case "stop":
      case "abort":
      case "interrupt":
        await interruptActiveSession();
        return true;
      case "retry": {
        const activeFailed = [...transcript()]
          .reverse()
          .find((entry) => entry.role === "user" && entry.failed);
        if (!activeFailed) {
          showNotice("没有可重试的失败消息", "info");
          return true;
        }
        showNotice("正在重试失败消息…", "info");
        await retryFailedMessage(activeFailed.id);
        return true;
      }
      default: {
        if (projectCommands().some((c) => c.name === cmdToken)) {
          return false;
        }
        showNotice(`Unknown command: /${cmd}`, "warn");
        return true;
      }
    }
  };

  const submitPrompt = async (
    rawText: string,
    attachments?: ChatAttachment[],
    options?: {
      originalMessageId?: string;
      context?: PromptContext;
      failedRequest?: FailedRequestSnapshot;
    },
  ) => {
    const presetSnapshot = options?.failedRequest;
    const text = (presetSnapshot?.content ?? rawText).trim();
    const outgoingAttachments = presetSnapshot
      ? presetSnapshot.attachments
      : attachments;
    if (!text && !outgoingAttachments?.length) return;

    const originalMessageId = options?.originalMessageId?.trim();
    const localUserId = originalMessageId || `user-${crypto.randomUUID()}`;

    setPromptHistory((prev) => [text, ...prev.filter((h) => h !== text)].slice(0, 50));

    if (!originalMessageId && !presetSnapshot && (await handleSlashCommand(text))) {
      return;
    }

    let targetSessionId: string | null = null;
    let failedSendKey: string | null = null;
    let clientRequestId = "";
    let requestSnapshot: FailedRequestSnapshot | undefined = presetSnapshot
      ? {
          ...presetSnapshot,
          ...(presetSnapshot.context ? { context: { ...presetSnapshot.context } } : {}),
          ...(presetSnapshot.attachments
            ? { attachments: presetSnapshot.attachments.map((a) => ({ ...a })) }
            : {}),
        }
      : undefined;
    if (!requestSnapshot) {
      const prefix = /^[@/](code|chat)\s+([\s\S]+)$/i.exec(text);
      const [directive, skill] = text.split(/\s+/);
      const projectDirective = text.startsWith("/") && (projectCommands().some(c => "/" + c.name === directive)
        || (directive === "/skill" && projectSkills().some(s => s.id === skill)));
      const turnMode = prefix ? (prefix[1]!.toLowerCase() === "code" ? "code" : "chat")
        : projectDirective || /^@opencode\s+/i.test(text) ? "code" : mode();
      const tier = modelTier();
      const localId = tier === "local" ? localModelId() : undefined;
      const context = options?.context;
      requestSnapshot = {
        mode: activeSession()?.mode ?? mode(),
        turnMode,
        content: prefix?.[2] || text || "请查看附件。",
        platform: "cli",
        modelTier: tier,
        ...(localId ? { localModelId: localId } : {}),
        ...(context ? { context: { ...context } } : {}),
        ...(outgoingAttachments?.length
          ? { attachments: outgoingAttachments.map((a) => ({ ...a })) }
          : {}),
      };
    }
    const snapshot = requestSnapshot;
    try {
      let current = activeSession();
      if (!current) {
        current = await props.client.createSession({
          mode: snapshot.mode,
          title: text.slice(0, 56),
          workspacePath: props.options.directory,
          modelTier: snapshot.modelTier ?? modelTier(),
        });
        setActiveSession(current);
        setSessions((prev) => [current!, ...prev]);
      }

      setRoute("session");

      targetSessionId = current.id;
      failedSendKey = failedSendMessageKey(targetSessionId, localUserId);
      if (originalMessageId) {
        clientRequestId =
          failedSendRequestIds.get(failedSendKey) ?? crypto.randomUUID();
      } else {
        clientRequestId = crypto.randomUUID();
      }
      const optimisticEntry: TranscriptEntry = {
        id: localUserId,
        role: "user",
        mode: snapshot.mode,
        content: snapshot.content,
        ...(snapshot.attachments?.length ? { attachments: snapshot.attachments } : {}),
        parts: [],
        diffs: [],
        streaming: false,
        // No DB row yet: the server persists the user message only when the
        // turn actually starts executing (it may be queued, HTTP 202).
        pending: true,
        failedRequest: snapshot,
        createdAt: new Date().toISOString(),
      };
      setTranscript((prev) =>
        prev.some((entry) => entry.id === localUserId)
          ? prev.map((entry) => (entry.id === localUserId ? optimisticEntry : entry))
          : [...prev, optimisticEntry],
      );

      setIsRunning(true);
      const { messageId, deduplicated } = await props.client.sendMessage(current.id, {
        turnMode: snapshot.turnMode,
        content: snapshot.content,
        platform: snapshot.platform,
        ...(snapshot.modelTier ? { modelTier: snapshot.modelTier } : {}),
        clientRequestId,
        ...(snapshot.localModelId ? { localModelId: snapshot.localModelId } : {}),
        ...(snapshot.cloudModelId ? { cloudModelId: snapshot.cloudModelId } : {}),
        ...(snapshot.context ? { context: snapshot.context } : {}),
        ...(snapshot.attachments?.length
          ? { attachments: snapshot.attachments }
          : {}),
      });
      if (failedSendKey) failedSendRequestIds.delete(failedSendKey);
      if (activeSession()?.id !== current.id) return;
      if (deduplicated) {
        // The server already had this exact request (e.g. a lost response from
        // an earlier attempt whose turn may even have finished). Reload the
        // authoritative history/stream state so a completed retry restores
        // history and stops running instead of waiting for SSE events that
        // will never arrive.
        await selectSession(current.id);
        return;
      }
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
                ? {
                    ...entry,
                    turnMessageId: messageId,
                    pending: true,
                    failed: false,
                    error: undefined,
                    failedRequest: undefined,
                  }
                : entry,
            ),
      );
    } catch (err) {
      if (targetSessionId && clientRequestId) {
        const key =
          failedSendKey ?? failedSendMessageKey(targetSessionId, localUserId);
        if (failedSendRequestIds.size >= 50) {
          const oldest = failedSendRequestIds.keys().next().value;
          if (oldest !== undefined) failedSendRequestIds.delete(oldest);
        }
        failedSendRequestIds.set(key, clientRequestId);
      }
      const failureMessage =
        err instanceof Error ? err.message : "Failed to send message";
      const fallbackSnapshot: FailedRequestSnapshot =
        requestSnapshot ?? {
          mode: activeSession()?.mode ?? mode(),
          turnMode: presetSnapshot?.turnMode ?? mode(),
          content: text || "请查看附件。",
          platform: "cli",
          modelTier: modelTier(),
          ...(modelTier() === "local" && localModelId()
            ? { localModelId: localModelId() }
            : {}),
          ...(options?.context ? { context: { ...options.context } } : {}),
          ...(outgoingAttachments?.length
            ? { attachments: outgoingAttachments.map((a) => ({ ...a })) }
            : {}),
        };
      setTranscript((prev) => {
        if (prev.some((entry) => entry.id === localUserId)) {
          return prev.map((entry) =>
            entry.id === localUserId
              ? {
                  ...entry,
                  pending: false,
                  failed: true,
                  error: failureMessage,
                  streaming: false,
                  failedRequest: fallbackSnapshot,
                }
              : entry,
          );
        }
        return [
          ...prev,
          {
            id: localUserId,
            role: "user" as const,
            mode: fallbackSnapshot.mode,
            content: fallbackSnapshot.content,
            ...(fallbackSnapshot.attachments?.length
              ? { attachments: fallbackSnapshot.attachments }
              : {}),
            parts: [],
            diffs: [],
            streaming: false,
            pending: false,
            failed: true,
            error: failureMessage,
            failedRequest: fallbackSnapshot,
            createdAt: new Date().toISOString(),
          },
        ];
      });
      if (pendingTurns() === 0 && !transcript().some((entry) => entry.streaming)) {
        setIsRunning(false);
      }
      showNotice(failureMessage, "error");
    }
  };

  const retryFailedMessage = async (messageId?: string) => {
    const entries = transcript();
    const target = messageId
      ? entries.find((entry) => entry.id === messageId)
      : [...entries].reverse().find((entry) => entry.role === "user" && entry.failed);
    if (!target || target.role !== "user" || !target.failed) {
      showNotice("没有可重试的失败消息", "info");
      return;
    }
    if (isRunning()) {
      showNotice("当前仍在生成，请先停止或等待完成", "warn");
      return;
    }
    const snapshot: FailedRequestSnapshot =
      target.failedRequest ?? {
        mode: target.mode,
        turnMode: mode(),
        content: target.content,
        platform: "cli",
        modelTier: modelTier(),
        ...(modelTier() === "local" && localModelId()
          ? { localModelId: localModelId() }
          : {}),
        ...(target.attachments?.length ? { attachments: target.attachments } : {}),
      };
    await submitPrompt(snapshot.content, snapshot.attachments, {
      originalMessageId: target.id,
      failedRequest: snapshot,
    });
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
    pendingTurns,
    replyForm,
    cancelForm,
    isRunning,
    connectionState,
    health,
    mcpTools,
    projectCommands,
    projectSkills,
    projectReferences,
    chatSkills,
    refreshStatus,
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
    retryFailedMessage,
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
