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
  ChatAttachment,
  CodeDiffPayload,
  EngineKind,
  InteractionMode,
  Message,
  ModelTier,
  OmniSSEEvent,
  Session,
  TranscriptPart,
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
  /** Authoritative ordered parts from OpenCode; rendering prefers these when complete. */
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
  if (index === -1) return [...parts, { kind, partId, text: delta }];
  const part = parts[index];
  if (!part || part.kind !== kind) return parts;
  const next = parts.slice();
  next[index] = { ...part, text: part.text + delta };
  return next;
}

function finalizeRunningParts(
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

  const setModelSelection = (tier: ModelTier, modelId?: string) => {
    const targetMode = mode();
    setModelTierByMode((prev) => ({ ...prev, [targetMode]: tier }));
    if (tier === "local" && modelId) {
      setLocalModelByMode((prev) => ({ ...prev, [targetMode]: modelId }));
    }
    showNotice(
      tier === "local" && modelId ? `Model set to ${modelId}` : `Model tier set to ${tier}`,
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

  const toolsFromParts = (parts: TranscriptPart[]): ToolCallItem[] =>
    parts
      .filter(
        (part): part is Extract<TranscriptPart, { kind: "tool" }> => part.kind === "tool",
      )
      .map((part) => ({
        callId: part.callId,
        engine: "opencode",
        toolName: part.toolName,
        args: part.args,
        status: part.status,
        ...(part.result !== undefined ? { result: part.result } : {}),
        startedAtMs: Date.parse(part.startedAt) || undefined,
        completedAtMs: part.completedAt
          ? Date.parse(part.completedAt) || undefined
          : undefined,
      }));

  const reasoningFromParts = (parts: TranscriptPart[]): string =>
    parts
      .filter(
        (part): part is Extract<TranscriptPart, { kind: "reasoning" }> =>
          part.kind === "reasoning",
      )
      .map((part) => part.text)
      .join("\n\n");

  const partsFromLegacy = (input: {
    id: string;
    content: string;
    reasoning?: string;
    tools: ToolCallItem[];
  }): TranscriptPart[] => {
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
  };

  const mapPersistedMessages = (messages: Message[]): TranscriptEntry[] =>
    messages.map((m) => {
      const rawTools = Array.isArray(m.metadata?.tools)
        ? (m.metadata.tools as Array<Record<string, unknown>>)
        : [];
      const mappedTools: ToolCallItem[] = rawTools.map((t) => ({
        callId: String(t.callId ?? crypto.randomUUID()),
        engine: (t.engine as EngineKind) ?? (m.mode === "code" ? "opencode" : "mastra"),
        toolName: String(t.toolName ?? "tool"),
        args: (t.args as Record<string, unknown>) ?? {},
        status: t.status === "error" ? "error" : t.status === "running" ? "running" : "success",
        result: t.result,
        startedAtMs:
          typeof t.startedAt === "string" ? Date.parse(t.startedAt) || undefined : undefined,
        completedAtMs:
          typeof t.completedAt === "string" ? Date.parse(t.completedAt) || undefined : undefined,
      }));

      const storedParts = Array.isArray(m.metadata?.parts)
        ? (m.metadata.parts as TranscriptPart[])
        : [];
      const parts =
        m.role === "assistant"
          ? storedParts.length > 0
            ? storedParts
            : partsFromLegacy({
                id: m.id,
                content: m.content,
                reasoning:
                  typeof m.metadata?.reasoning === "string"
                    ? m.metadata.reasoning
                    : undefined,
                tools: mappedTools,
              })
          : [];
      const reasoning =
        typeof m.metadata?.reasoning === "string"
          ? m.metadata.reasoning
          : reasoningFromParts(parts) || undefined;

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
        engine:
          (m.metadata?.engine as EngineKind | undefined) ??
          (m.mode === "code" ? "opencode" : "mastra"),
        modelId: m.metadata?.modelId as string | undefined,
        content: m.content,
        reasoning,
        tools: storedParts.length > 0 ? toolsFromParts(parts) : mappedTools,
        parts,
        diffs: rawDiffs,
        streaming: false,
        usage,
        ...(typeof m.metadata?.finish === "string" ? { finish: m.metadata.finish } : {}),
        ...(m.metadata?.interrupted === true ? { interrupted: true } : {}),
        ...(typeof m.metadata?.error === "object" && m.metadata.error
          ? { error: String((m.metadata.error as { message?: unknown }).message ?? "") }
          : {}),
        createdAt: m.createdAt,
      };
    });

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
            parts: [],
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
              parts: [],
              diffs: [],
              streaming: true,
              createdAt: event.timestamp,
              startedAtMs: streamStartMs,
            },
          ];
        });
        break;
      }

      case "message.part.started":
      case "message.part.updated": {
        const { messageId, part } = event.payload;
        const cutoff = snapshotCutoff.get(messageId);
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
                mode: mode(),
                content: "",
                reasoning: "",
                tools: [],
                parts: [part],
                diffs: [],
                streaming: true,
                createdAt: event.timestamp,
                startedAtMs: streamStartMs || Date.now(),
              },
            ];
          }
          return prev.map((entry, index) =>
            index === existing
              ? { ...entry, parts: upsertPart(entry.parts, part), streaming: true }
              : entry,
          );
        });
        break;
      }

      case "message.part.delta": {
        const { messageId, partId, kind, delta } = event.payload;
        const cutoff = snapshotCutoff.get(messageId);
        if (cutoff !== undefined && Date.parse(event.timestamp) <= cutoff) {
          break;
        }
        setIsRunning(true);
        if (streamStartMs === 0) {
          streamStartMs = Date.now();
        }
        streamCharCount += delta.length;
        const elapsedSec = Math.max(0.15, (Date.now() - streamStartMs) / 1000);
        setLiveTps(Math.round(((streamCharCount / 4) / elapsedSec) * 10) / 10);
        setTranscript((prev) => {
          const existing = prev.findIndex((entry) => entry.id === messageId);
          if (existing === -1) {
            return [
              ...prev,
              {
                id: messageId,
                role: "assistant",
                mode: mode(),
                content: "",
                reasoning: "",
                tools: [],
                parts: [{ kind, partId, text: delta }],
                diffs: [],
                streaming: true,
                createdAt: event.timestamp,
                startedAtMs: streamStartMs || Date.now(),
              },
            ];
          }
          return prev.map((entry, index) =>
            index === existing
              ? {
                  ...entry,
                  parts: appendPartDelta(entry.parts, partId, kind, delta),
                  streaming: true,
                }
              : entry,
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
          usage,
          reasoning,
          parts: completedParts,
          finish,
          error: completedError,
          interrupted,
        } = event.payload;
        snapshotCutoff.delete(messageId);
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
                startedAtMs: streamStartMs || completedAtMs,
                completedAtMs,
              },
            ];
          }
          return prev.map((item) =>
            item.id === messageId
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
                        tools: item.tools.map((tool) =>
                          tool.status === "running"
                            ? {
                                ...tool,
                                status: "error" as const,
                                result: tool.result ?? "未收到工具结果（回合已结束）",
                                completedAtMs,
                              }
                            : tool,
                        ),
                        parts: finalizeRunningParts(
                          item.parts,
                          "未收到工具结果（回合已结束）",
                          completedAtMs,
                        ),
                      }),
                  ...(completedError ? { error: completedError.message } : {}),
                  ...(finish ? { finish } : {}),
                  ...(interrupted ? { interrupted: true } : {}),
                }
              : item,
          );
        });
        renderer.requestRender();
        break;
      }

      case "code.diff": {
        const diffPayload = event.payload;
        setSessionDiffs((prev) => {
          const filtered = prev.filter((d) => d.filePath !== diffPayload.filePath);
          return [diffPayload, ...filtered];
        });
        setTranscript((prev) => {
          let target = diffPayload.messageId
            ? prev.findIndex((entry) => entry.id === diffPayload.messageId)
            : -1;
          if (target === -1) {
            for (let i = prev.length - 1; i >= 0; i--) {
              if (prev[i]?.role === "assistant") {
                target = i;
                break;
              }
            }
          }
          if (target !== -1) {
            return prev.map((entry, index) =>
              index === target
                ? {
                    ...entry,
                    diffs: [
                      diffPayload,
                      ...entry.diffs.filter((d) => d.filePath !== diffPayload.filePath),
                    ],
                  }
                : entry,
            );
          }
          return [
            ...prev,
            {
              id: diffPayload.messageId ?? `diff-${crypto.randomUUID()}`,
              role: "assistant",
              mode: "code",
              engine: "opencode",
              content: "",
              tools: [],
              parts: [],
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
            return [
              ...prev.slice(0, -1),
              {
                ...last,
                streaming: false,
                error: event.payload.message,
                tools: last.tools.map((tool) =>
                  tool.status === "running"
                    ? {
                        ...tool,
                        status: "error" as const,
                        result: tool.result ?? "工具执行未完成（回合异常结束）",
                      }
                    : tool,
                ),
                parts: finalizeRunningParts(last.parts, "工具执行未完成（回合异常结束）"),
              },
            ];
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
      const { session, messages, activeStream } = await props.client.getSession(sessionId);
      setActiveSession(session);
      setMode(session.mode);
      setModelTierByMode((prev) => ({ ...prev, [session.mode]: session.modelTier }));
      snapshotCutoff.clear();
      const mapped = mapPersistedMessages(messages);

      if (activeStream && !mapped.some((m) => m.id === activeStream.messageId)) {
        const startedAtMs = Date.parse(activeStream.startedAt) || Date.now();
        streamStartMs = startedAtMs;
        streamCharCount = activeStream.content.length + activeStream.reasoning.length;
        snapshotCutoff.set(
          activeStream.messageId,
          Date.parse(activeStream.updatedAt) || Date.now(),
        );
        const activeTools: ToolCallItem[] = activeStream.tools.map((t) => ({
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
              : partsFromLegacy({
                  id: activeStream.messageId,
                  content: activeStream.content,
                  reasoning: activeStream.reasoning,
                  tools: activeTools,
                }),
          diffs: activeStream.diffs,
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

      // Newest turn first so a file's latest patch wins in the sidebar.
      const persistedDiffs = [...mapped].reverse().flatMap((entry) => entry.diffs);
      const seen = new Set<string>();
      const latestDiffs: CodeDiffPayload[] = [];
      for (const diff of persistedDiffs) {
        if (seen.has(diff.filePath)) continue;
        seen.add(diff.filePath);
        latestDiffs.push(diff);
      }
      setSessionDiffs(latestDiffs);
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

      setTranscript((prev) => [
        ...prev,
        {
          id: `user-${crypto.randomUUID()}`,
          role: "user",
          mode: current!.mode,
          content: text || "请查看附件。",
          tools: [],
          parts: [],
          diffs: [],
          streaming: false,
          createdAt: new Date().toISOString(),
        },
      ]);

      setIsRunning(true);
      await props.client.sendMessage(current.id, {
        content: text || "请查看附件。",
        platform: "cli",
        modelTier: modelTier(),
        ...(modelTier() === "local" && localModelId() ? { localModelId: localModelId() } : {}),
        ...(attachments?.length ? { attachments } : {}),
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
    const completedAtMs = Date.now();
    setTranscript((prev) =>
      prev.map((m) =>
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
