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
export const omniStreamControl = {
  /** Guards against out-of-order `selectSession` completions. */
  selectSeq: 0,
  /** In-flight "stop" request so regenerate/recall never races an abort. */
  abortInFlight: null as Promise<void> | null,
  /** Deltas at/before these timestamps are already in an activeStream snapshot. */
  snapshotCutoff: new Map<string, number>(),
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
  opencodeCommands: OpenCodeCommandInfo[];
  opencodeSkills: OpenCodeSkillInfo[];
  opencodeReferences: OpenCodeReferenceInfo[];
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
  setOpencodeCommands: (commands: OpenCodeCommandInfo[]) => void;
  setOpencodeSkills: (skills: OpenCodeSkillInfo[]) => void;
  setOpencodeReferences: (references: OpenCodeReferenceInfo[]) => void;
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
  opencodeCommands: [],
  opencodeSkills: [],
  opencodeReferences: [],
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
  setOpencodeCommands: (opencodeCommands) => set({ opencodeCommands }),
  setOpencodeSkills: (opencodeSkills) => set({ opencodeSkills }),
  setOpencodeReferences: (opencodeReferences) => set({ opencodeReferences }),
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
