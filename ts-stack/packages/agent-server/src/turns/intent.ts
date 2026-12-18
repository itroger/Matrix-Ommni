import type {
  ChatAttachment,
  ClientPlatform,
  InteractionMode,
  ModelTier,
  PromptContext,
  SendMessageRequest,
  SessionCommandRequest,
  SessionSkillRequest,
} from "@matrix-agent/shared-types";

/** The UI records the failure, but the model never received this turn. */
export class TurnNotDispatchedError extends Error {}

/**
 * Serializable description of one queued task. It is persisted with the user
 * message (`metadata.turnIntent`) and restored after a restart, so queued
 * work never depends on in-memory callbacks to know what to execute.
 */
export interface MessageTurnIntent extends SendMessageRequest {
  kind: "message";
}

export interface OpenCodeTurnIntentFields {
  content: string;
  platform: ClientPlatform;
  modelTier?: ModelTier;
  localModelId?: string;
  cloudModelId?: string;
  context?: PromptContext;
  attachments?: ChatAttachment[];
  /**
   * Canonical (realpath) project workspace root that the user approved when
   * this OpenCode command / skill-resume intent was accepted. Persisted with
   * the intent so execution and restart recovery can verify that the session
   * workspace and authorization scope have not changed.
   */
  approvedWorkspaceRoot?: string;
}

export interface OpenCodeCommandTurnIntent extends OpenCodeTurnIntentFields {
  kind: "opencode.command";
  command: SessionCommandRequest;
}

export interface OpenCodeSkillResumeTurnIntent extends OpenCodeTurnIntentFields {
  kind: "opencode.skill";
  skill: SessionSkillRequest;
}

export type TurnIntent =
  MessageTurnIntent | OpenCodeCommandTurnIntent | OpenCodeSkillResumeTurnIntent;

export type TurnIntentKind = TurnIntent["kind"];

const TURN_INTENT_KINDS: ReadonlySet<string> = new Set([
  "message",
  "opencode.command",
  "opencode.skill",
]);

function normalizePlatform(platform: unknown): ClientPlatform {
  return platform === "web" || platform === "cli" || platform === "ios" || platform === "macos"
    ? platform
    : "web";
}

function normalizeApprovedWorkspaceRoot(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function messageTurnIntent(input: SendMessageRequest): MessageTurnIntent {
  return { ...input, kind: "message" };
}

export function openCodeCommandTurnIntent(
  input: SessionCommandRequest,
  approvedWorkspaceRoot?: string,
): OpenCodeCommandTurnIntent {
  const name = input.name.replace(/^\/+/, "").trim();
  const command: SessionCommandRequest = { ...input, name };
  const content = input.text.trim() ? `/${name} ${input.text}` : `/${name}`;
  const workspaceRoot = normalizeApprovedWorkspaceRoot(approvedWorkspaceRoot);
  return {
    kind: "opencode.command",
    content,
    platform: input.platform,
    ...(input.modelTier ? { modelTier: input.modelTier } : {}),
    ...(input.localModelId ? { localModelId: input.localModelId } : {}),
    ...(input.cloudModelId ? { cloudModelId: input.cloudModelId } : {}),
    ...(input.context ? { context: input.context } : {}),
    ...(input.attachments?.length ? { attachments: input.attachments } : {}),
    ...(workspaceRoot ? { approvedWorkspaceRoot: workspaceRoot } : {}),
    command,
  };
}

export function openCodeSkillResumeTurnIntent(
  input: SessionSkillRequest,
  approvedWorkspaceRoot?: string,
): OpenCodeSkillResumeTurnIntent {
  const skill: SessionSkillRequest = { ...input, resume: true };
  const workspaceRoot = normalizeApprovedWorkspaceRoot(approvedWorkspaceRoot);
  return {
    kind: "opencode.skill",
    content: `[skill] ${skill.id}`,
    platform: skill.platform,
    ...(skill.modelTier ? { modelTier: skill.modelTier } : {}),
    ...(skill.localModelId ? { localModelId: skill.localModelId } : {}),
    ...(skill.cloudModelId ? { cloudModelId: skill.cloudModelId } : {}),
    ...(workspaceRoot ? { approvedWorkspaceRoot: workspaceRoot } : {}),
    skill,
  };
}

export function isTurnIntent(value: unknown): value is TurnIntent {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== "string" || !TURN_INTENT_KINDS.has(record.kind)) return false;
  if (typeof record.content !== "string") return false;
  if (record.kind === "message") return typeof record.platform === "string";
  if (record.kind === "opencode.command") {
    const command = record.command;
    return (
      Boolean(command) &&
      typeof command === "object" &&
      typeof (command as { name?: unknown }).name === "string"
    );
  }
  const skill = record.skill;
  return (
    Boolean(skill) &&
    typeof skill === "object" &&
    typeof (skill as { id?: unknown }).id === "string"
  );
}

export function normalizeTurnIntent(input: SendMessageRequest | TurnIntent): TurnIntent {
  return isTurnIntent(input) ? input : messageTurnIntent(input);
}

/**
 * Restores a persisted intent. Rows written before `turnIntent` existed fall
 * back to the legacy metadata/send-message fields.
 */
export function parseTurnIntent(value: unknown): TurnIntent | null {
  if (!isTurnIntent(value)) return null;
  if (value.kind === "message") {
    return { ...value, kind: "message", platform: normalizePlatform(value.platform) };
  }
  const approvedWorkspaceRoot = normalizeApprovedWorkspaceRoot(value.approvedWorkspaceRoot);
  if (value.kind === "opencode.command") {
    const command = value.command;
    const name = command.name.replace(/^\/+/, "").trim();
    if (!name) return null;
    return openCodeCommandTurnIntent(
      {
        ...command,
        name,
        text: command.text ?? "",
        platform: normalizePlatform(command.platform ?? value.platform),
      },
      approvedWorkspaceRoot,
    );
  }
  const skill = value.skill;
  if (!skill.id.trim()) return null;
  return openCodeSkillResumeTurnIntent(
    {
      ...skill,
      resume: true,
      platform: normalizePlatform(skill.platform ?? value.platform),
    },
    approvedWorkspaceRoot,
  );
}

export function intentToMessageRequest(intent: MessageTurnIntent): SendMessageRequest {
  const { kind: _kind, ...input } = intent;
  return input;
}

export function turnIntentMode(intent: TurnIntent): InteractionMode {
  if (intent.kind !== "message") return "code";
  return intent.turnMode === "code" ? "code" : "chat";
}

export function routeTurn(input: SendMessageRequest): {
  mode: InteractionMode;
  input: SendMessageRequest;
} {
  return { mode: input.turnMode === "code" ? "code" : "chat", input };
}
