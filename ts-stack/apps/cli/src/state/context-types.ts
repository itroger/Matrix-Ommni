import type {
  ChatWorkspaceSkillSummary,
  ConnectionState,
  FailedRequestSnapshot,
  MCPToolSummary,
  OmniClient,
  TranscriptEntry,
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
  OpenCodeCommandInfo,
  OpenCodeFsEntry,
  OpenCodeReferenceInfo,
  OpenCodeSkillInfo,
  PromptContext,
  Session,
} from "@matrix-agent/shared-types";
import type { SyntaxStyle } from "@opentui/core";
import type { CliOptions } from "../cli-args.ts";
import type { ThemePalette } from "../theme.ts";

export type AppRoute = "home" | "session";
export type ActiveModal = "none" | "command" | "sessions" | "tiers" | "themes" | "status" | "help";

export interface NoticeMessage {
  id: string;
  level: "info" | "success" | "warn" | "error";
  title?: string;
  text: string;
}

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
  pendingTurns: () => number;
  replyForm: (
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ) => Promise<void>;
  cancelForm: (formId: string, message?: string) => Promise<void>;

  isRunning: () => boolean;
  connectionState: () => ConnectionState;
  health: () => OmniHealthStatus | null;
  mcpTools: () => MCPToolSummary[];
  projectCommands: () => OpenCodeCommandInfo[];
  projectSkills: () => OpenCodeSkillInfo[];
  projectReferences: () => OpenCodeReferenceInfo[];
  chatSkills: () => ChatWorkspaceSkillSummary[];
  refreshStatus: () => Promise<void>;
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

  submitPrompt: (
    rawText: string,
    attachments?: ChatAttachment[],
    options?: {
      originalMessageId?: string;
      context?: PromptContext;
      failedRequest?: FailedRequestSnapshot;
    },
  ) => Promise<void>;
  retryFailedMessage: (messageId?: string) => Promise<void>;
  interruptActiveSession: () => Promise<void>;
  quitApp: () => void;
}
