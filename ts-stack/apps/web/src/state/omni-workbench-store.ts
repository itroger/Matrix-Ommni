import {
  dedupeDiffs,
  type ChatWorkspaceSkillSummary,
  type ConnectionState,
  type MCPToolSummary,
  type TranscriptEntry,
} from "@matrix-agent/client-sdk";
import type {
  ApprovalRequest,
  CodeDiffPayload,
  FormRequest,
  InteractionMode,
  TurnMode,
  ModelTier,
  OmniHealthStatus,
  OpenCodeCommandInfo,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  Session,
} from "@matrix-agent/shared-types";
import { create } from "zustand";

export type OmniToastTone = "info" | "success" | "warn" | "error";

export interface OmniToast {
  text: string;
  tone: OmniToastTone;
}

/**
 * Non-reactive stream bookkeeping shared between the SSE handler and the
 * session actions. Kept outside the zustand store because it must never
 * trigger re-renders.
 */
export interface InFlightSend {
  /** Target session once known; null while a new session is still being created. */
  sessionId: string | null;
  /** Stop generation at the time the send started. */
  stopSeq: number;
  /** Set when a later stop must cancel this send. */
  superseded: boolean;
  /** True once the server accepted this send (HTTP 202). */
  accepted: boolean;
  /** Idempotency key generated once for this logical send. */
  clientRequestId: string;
  /** Assistant/turn message id returned once the server accepted this send. */
  acceptedMessageId: string | null;
  /** Per-session send sequence once the target session is known. */
  taskSeq: number;
  /** Aborts the underlying send POST when stop cleanup times out. */
  controller: AbortController;
  /** True once the send's HTTP request has settled. */
  settled: boolean;
  /** Resolves once the send's HTTP request has settled. */
  done: Promise<void>;
}

export const omniStreamControl = {
  /** Guards against out-of-order `selectSession` completions. */
  selectSeq: 0,
  /** Monotonic stop generation used to detect sends racing a stop. */
  stopSeq: 0,
  /** In-flight "stop" request so regenerate/recall never races an abort. */
  abortInFlight: null as Promise<void> | null,
  /**
   * Sends whose HTTP request may still be in flight. A stop marks the sends it
   * supersedes and aborts immediately, then issues a follow-up abort if one of
   * those late sends is accepted after the first stop request settled.
   */
  inflightSends: new Set<InFlightSend>(),
  /** Monotonic per-session send sequence; guards late aborts from killing newer tasks. */
  sendSeq: 0,
  latestSendSeqBySession: new Map<string, number>(),
  /** Deltas at/before these timestamps are already in an activeStream snapshot. */
  snapshotCutoff: new Map<string, number>(),
  /**
   * Idempotency keys of failed send requests, keyed by session + prompt
   * fingerprint. Retrying the same failed prompt reuses its original key so a
   * request that actually reached the server is deduplicated instead of
   * persisted twice.
   */
  failedSendClientRequestIds: new Map<string, string>(),
  /** Live TPS sampling window. */
  metrics: { startMs: 0, chars: 0 },
};

export interface OmniWorkbenchState {
  sessions: Session[];
  activeSession: Session | null;
  mode: InteractionMode;
  turnMode: TurnMode;
  setTurnMode: (mode: TurnMode) => void;
  workspacePath: string;
  modelTierByMode: Record<InteractionMode, ModelTier>;
  localModelByMode: Record<InteractionMode, string | undefined>;
  transcript: TranscriptEntry[];
  sessionDiffs: CodeDiffPayload[];
  selectedDiffPath: string | null;
  pendingApprovals: ApprovalRequest[];
  pendingForms: FormRequest[];
  isRunning: boolean;
  /** Turns accepted (202) but still queued behind the active turn. */
  pendingTurns: number;
  liveTps: number;
  connectionState: ConnectionState;
  health: OmniHealthStatus | null;
  mcpTools: MCPToolSummary[];
  projectCommands: OpenCodeCommandInfo[];
  projectSkills: OpenCodeSkillInfo[];
  projectReferences: OpenCodeReferenceInfo[];
  chatSkills: ChatWorkspaceSkillSummary[];
  toast: OmniToast | null;

  setSessions: (sessions: Session[]) => void;
  upsertSession: (session: Session) => void;
  removeSession: (sessionId: string) => void;
  setActiveSession: (session: Session | null) => void;
  setMode: (mode: InteractionMode) => void;
  setWorkspacePath: (path: string) => void;
  setModelTierForMode: (mode: InteractionMode, tier: ModelTier) => void;
  setLocalModelForMode: (mode: InteractionMode, modelId: string | undefined) => void;
  setTranscript: (transcript: TranscriptEntry[]) => void;
  appendTranscriptEntry: (entry: TranscriptEntry) => void;
  removeTranscriptEntry: (entryId: string) => void;
  setSessionDiffs: (diffs: CodeDiffPayload[]) => void;
  prependSessionDiff: (diff: CodeDiffPayload) => void;
  setSelectedDiffPath: (path: string | null) => void;
  setPendingApprovals: (approvals: ApprovalRequest[]) => void;
  removePendingApproval: (approvalId: string) => void;
  setPendingForms: (forms: FormRequest[]) => void;
  removePendingForm: (formId: string) => void;
  setIsRunning: (running: boolean) => void;
  setPendingTurns: (count: number) => void;
  setLiveTps: (tps: number) => void;
  setConnectionState: (state: ConnectionState) => void;
  setHealth: (health: OmniHealthStatus | null) => void;
  setMcpTools: (tools: MCPToolSummary[]) => void;
  setProjectCommands: (commands: OpenCodeCommandInfo[]) => void;
  setProjectSkills: (skills: OpenCodeSkillInfo[]) => void;
  setProjectReferences: (references: OpenCodeReferenceInfo[]) => void;
  setChatSkills: (skills: ChatWorkspaceSkillSummary[]) => void;
  notify: (text: string, tone?: OmniToastTone) => void;
  setToast: (toast: OmniToast | null) => void;
  /** Clears the conversation view (new session / mode switch / deleted session). */
  resetConversation: () => void;
}

let toastTimer: ReturnType<typeof setTimeout> | null = null;

export const useOmniWorkbenchStore = create<OmniWorkbenchState>((set) => ({
  sessions: [],
  activeSession: null,
  mode: "chat",
  turnMode: "chat",
  setTurnMode: (turnMode) => set({ turnMode }),
  workspacePath: "",
  modelTierByMode: { chat: "local", code: "cloud-fast" },
  localModelByMode: { chat: undefined, code: undefined },
  transcript: [],
  sessionDiffs: [],
  selectedDiffPath: null,
  pendingApprovals: [],
  pendingForms: [],
  isRunning: false,
  pendingTurns: 0,
  liveTps: 0,
  connectionState: "connecting",
  health: null,
  mcpTools: [],
  projectCommands: [],
  projectSkills: [],
  projectReferences: [],
  chatSkills: [],
  toast: null,

  setSessions: (sessions) => set({ sessions }),
  upsertSession: (session) =>
    set((s) => ({
      sessions: s.sessions.some((item) => item.id === session.id)
        ? s.sessions.map((item) => (item.id === session.id ? session : item))
        : [session, ...s.sessions],
    })),
  removeSession: (sessionId) =>
    set((s) => ({ sessions: s.sessions.filter((item) => item.id !== sessionId) })),
  // pendingForms belong to the active session only. Clear them whenever the
  // active session identity changes (switch, new session, delete → null) so a
  // background session's question never leaks into the newly opened one.
  // selectSession refetches them via listForms right after switching.
  setActiveSession: (activeSession) =>
    set((s) => ({
      activeSession,
      pendingForms:
        activeSession && s.activeSession && activeSession.id === s.activeSession.id
          ? s.pendingForms
          : [],
    })),
  setMode: (mode) => set({ mode }),
  setWorkspacePath: (workspacePath) => set({ workspacePath }),
  setModelTierForMode: (mode, tier) =>
    set((s) => ({ modelTierByMode: { ...s.modelTierByMode, [mode]: tier } })),
  setLocalModelForMode: (mode, modelId) =>
    set((s) => ({ localModelByMode: { ...s.localModelByMode, [mode]: modelId } })),
  setTranscript: (transcript) => set({ transcript }),
  appendTranscriptEntry: (entry) => set((s) => ({ transcript: [...s.transcript, entry] })),
  removeTranscriptEntry: (entryId) =>
    set((s) => ({ transcript: s.transcript.filter((entry) => entry.id !== entryId) })),
  setSessionDiffs: (sessionDiffs) => set({ sessionDiffs }),
  prependSessionDiff: (diff) =>
    set((s) => ({ sessionDiffs: dedupeDiffs([diff, ...s.sessionDiffs]) })),
  setSelectedDiffPath: (selectedDiffPath) => set({ selectedDiffPath }),
  setPendingApprovals: (pendingApprovals) => set({ pendingApprovals }),
  removePendingApproval: (approvalId) =>
    set((s) => ({ pendingApprovals: s.pendingApprovals.filter((a) => a.id !== approvalId) })),
  setPendingForms: (pendingForms) => set({ pendingForms }),
  removePendingForm: (formId) =>
    set((s) => ({ pendingForms: s.pendingForms.filter((form) => form.id !== formId) })),
  setIsRunning: (isRunning) => set({ isRunning }),
  setPendingTurns: (pendingTurns) => set({ pendingTurns }),
  setLiveTps: (liveTps) => set({ liveTps }),
  setConnectionState: (connectionState) => set({ connectionState }),
  setHealth: (health) => set({ health }),
  setMcpTools: (mcpTools) => set({ mcpTools }),
  setProjectCommands: (projectCommands) => set({ projectCommands }),
  setProjectSkills: (projectSkills) => set({ projectSkills }),
  setProjectReferences: (projectReferences) => set({ projectReferences }),
  setChatSkills: (chatSkills) => set({ chatSkills }),
  notify: (text, tone = "info") => {
    if (toastTimer) clearTimeout(toastTimer);
    set({ toast: { text, tone } });
    toastTimer = setTimeout(() => set({ toast: null }), 3200);
  },
  setToast: (toast) => set({ toast }),
  resetConversation: () =>
    set({
      transcript: [],
      sessionDiffs: [],
      selectedDiffPath: null,
      isRunning: false,
      pendingTurns: 0,
      liveTps: 0,
    }),
}));

/** Clears the pending toast timer (call from unmount cleanup). */
export function clearToastTimer(): void {
  if (toastTimer) clearTimeout(toastTimer);
}
