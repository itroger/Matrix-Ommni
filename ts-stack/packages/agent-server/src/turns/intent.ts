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

/**
 * Compact persisted representations stored in `messages.metadata.turnIntent`.
 *
 * Shared request fields live exactly once:
 * - `content` / `platform` in the message columns,
 * - `modelTier` / `localModelId` / `cloudModelId` / `context` / `attachments` /
 *   `turnMode` / `clientRequestId` at the top level of `messages.metadata`.
 *
 * The persisted intent carries only the task identity and task-specific fields
 * (`command` or `skill`) plus the approved workspace root. In-memory runtime
 * intents are still hydrated back into the full `TurnIntent` shape so callers,
 * idempotency checks, execution, and recovery keep the existing contract.
 */
export interface PersistedMessageTurnIntent {
  kind: "message";
}

export interface PersistedOpenCodeCommandTask {
  name: string;
  text: string;
  files?: SessionCommandRequest["files"];
  agents?: SessionCommandRequest["agents"];
  skills?: SessionCommandRequest["skills"];
  delivery?: SessionCommandRequest["delivery"];
}

export interface PersistedOpenCodeCommandTurnIntent {
  kind: "opencode.command";
  command: PersistedOpenCodeCommandTask;
  approvedWorkspaceRoot?: string;
}

export interface PersistedOpenCodeSkillResumeTurnIntent {
  kind: "opencode.skill";
  skill: { id: string };
  approvedWorkspaceRoot?: string;
}

export type PersistedTurnIntent =
  | PersistedMessageTurnIntent
  | PersistedOpenCodeCommandTurnIntent
  | PersistedOpenCodeSkillResumeTurnIntent;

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

/**
 * Canonicalizes optional list fields: an omitted list and an empty list are
 * semantically identical and both collapse to `undefined`. Request
 * construction, persistence, recovery, and idempotency fingerprinting all use
 * this rule so retries match regardless of how the client encoded empty lists.
 */
export function nonEmptyArray<T>(value: readonly T[] | undefined): T[] | undefined {
  return Array.isArray(value) && value.length > 0 ? [...value] : undefined;
}

function normalizeCommandFields(command: SessionCommandRequest): SessionCommandRequest {
  const {
    files: rawFiles,
    agents: rawAgents,
    skills: rawSkills,
    attachments: rawAttachments,
    ...rest
  } = command;
  const files = nonEmptyArray(rawFiles);
  const agents = nonEmptyArray(rawAgents);
  const skills = nonEmptyArray(rawSkills);
  const attachments = nonEmptyArray(rawAttachments);
  return {
    ...rest,
    text: command.text ?? "",
    ...(files ? { files } : {}),
    ...(agents ? { agents } : {}),
    ...(skills ? { skills } : {}),
    ...(attachments ? { attachments } : {}),
  };
}

function normalizeMessageIntent(intent: MessageTurnIntent): MessageTurnIntent {
  const { attachments: rawAttachments, ...rest } = intent;
  const attachments = nonEmptyArray(rawAttachments);
  return {
    ...rest,
    ...(attachments ? { attachments } : {}),
    turnMode: intent.turnMode ?? "chat",
    kind: "message",
    platform: normalizePlatform(intent.platform),
  };
}

function normalizeCommandIntent(intent: OpenCodeCommandTurnIntent): OpenCodeCommandTurnIntent {
  const { attachments: rawAttachments, ...rest } = intent;
  const attachments = nonEmptyArray(rawAttachments);
  return {
    ...rest,
    ...(attachments ? { attachments } : {}),
    command: normalizeCommandFields(intent.command),
  };
}

function normalizeSkillIntent(
  intent: OpenCodeSkillResumeTurnIntent,
): OpenCodeSkillResumeTurnIntent {
  return {
    ...intent,
    skill: { ...intent.skill, resume: true },
  };
}

export function messageTurnIntent(input: SendMessageRequest): MessageTurnIntent {
  return normalizeMessageIntent({ ...input, turnMode: input.turnMode ?? "chat", kind: "message" });
}

export function openCodeCommandTurnIntent(
  input: SessionCommandRequest,
  approvedWorkspaceRoot?: string,
): OpenCodeCommandTurnIntent {
  const name = input.name.replace(/^\/+/, "").trim();
  const command = normalizeCommandFields({ ...input, name });
  const content = input.text.trim() ? `/${name} ${input.text}` : `/${name}`;
  const attachments = nonEmptyArray(input.attachments);
  const workspaceRoot = normalizeApprovedWorkspaceRoot(approvedWorkspaceRoot);
  return {
    kind: "opencode.command",
    content,
    platform: input.platform,
    ...(input.modelTier ? { modelTier: input.modelTier } : {}),
    ...(input.localModelId ? { localModelId: input.localModelId } : {}),
    ...(input.cloudModelId ? { cloudModelId: input.cloudModelId } : {}),
    ...(input.context ? { context: input.context } : {}),
    ...(attachments ? { attachments } : {}),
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

export function serializePersistedTurnIntent(intent: TurnIntent): PersistedTurnIntent {
  if (intent.kind === "message") return { kind: "message" };
  const approvedWorkspaceRoot = normalizeApprovedWorkspaceRoot(intent.approvedWorkspaceRoot);
  if (intent.kind === "opencode.command") {
    const command = normalizeCommandFields(intent.command);
    return {
      kind: "opencode.command",
      command: {
        name: command.name,
        text: command.text,
        ...(command.files !== undefined ? { files: command.files } : {}),
        ...(command.agents !== undefined ? { agents: command.agents } : {}),
        ...(command.skills !== undefined ? { skills: command.skills } : {}),
        ...(command.delivery !== undefined ? { delivery: command.delivery } : {}),
      },
      ...(approvedWorkspaceRoot ? { approvedWorkspaceRoot } : {}),
    };
  }
  return {
    kind: "opencode.skill",
    skill: { id: intent.skill.id },
    ...(approvedWorkspaceRoot ? { approvedWorkspaceRoot } : {}),
  };
}

export function parsePersistedTurnIntent(value: unknown): PersistedTurnIntent | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (typeof record.kind !== "string" || !TURN_INTENT_KINDS.has(record.kind)) return null;
  // Legacy full TurnIntent rows carry content/platform at the top level and
  // are handled by parseTurnIntent() for backwards compatibility.
  if (typeof record.content === "string" || typeof record.platform === "string") return null;

  if (record.kind === "message") {
    return { kind: "message" };
  }
  const approvedWorkspaceRoot = normalizeApprovedWorkspaceRoot(record.approvedWorkspaceRoot);
  if (record.kind === "opencode.command") {
    if (!record.command || typeof record.command !== "object") return null;
    const command = record.command as Record<string, unknown>;
    if (typeof command.name !== "string" || typeof command.text !== "string") return null;
    const files = Array.isArray(command.files)
      ? nonEmptyArray(command.files as SessionCommandRequest["files"])
      : undefined;
    const agents = Array.isArray(command.agents)
      ? nonEmptyArray(command.agents as SessionCommandRequest["agents"])
      : undefined;
    const skills = Array.isArray(command.skills)
      ? nonEmptyArray(command.skills as SessionCommandRequest["skills"])
      : undefined;
    return {
      kind: "opencode.command",
      command: {
        name: command.name,
        text: command.text,
        ...(files ? { files } : {}),
        ...(agents ? { agents } : {}),
        ...(skills ? { skills } : {}),
        ...(command.delivery === "steer" || command.delivery === "queue"
          ? { delivery: command.delivery }
          : {}),
      },
      ...(approvedWorkspaceRoot ? { approvedWorkspaceRoot } : {}),
    };
  }
  if (!record.skill || typeof record.skill !== "object") return null;
  const skill = record.skill as Record<string, unknown>;
  if (typeof skill.id !== "string" || !skill.id.trim()) return null;
  return {
    kind: "opencode.skill",
    skill: { id: skill.id },
    ...(approvedWorkspaceRoot ? { approvedWorkspaceRoot } : {}),
  };
}

function readOptionalString(meta: Record<string, unknown>, key: string): string | undefined {
  const value = meta[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readOptionalModelTier(meta: Record<string, unknown>): ModelTier | undefined {
  return meta.modelTier === "local" || meta.modelTier === "cloud-fast" ? meta.modelTier : undefined;
}

function readOptionalContext(meta: Record<string, unknown>): PromptContext | undefined {
  return meta.context && typeof meta.context === "object" && !Array.isArray(meta.context)
    ? (meta.context as PromptContext)
    : undefined;
}

function readOptionalAttachments(meta: Record<string, unknown>): ChatAttachment[] | undefined {
  return Array.isArray(meta.attachments)
    ? nonEmptyArray(meta.attachments as ChatAttachment[])
    : undefined;
}

function readOptionalTurnMode(
  meta: Record<string, unknown>,
): "chat" | "code" | "image" | undefined {
  return meta.turnMode === "chat" || meta.turnMode === "code" || meta.turnMode === "image"
    ? meta.turnMode
    : undefined;
}

/**
 * Rebuilds a full runtime TurnIntent from a compact persisted turnIntent plus
 * the canonical message columns / metadata fields.
 */
export function hydratePersistedTurnIntent(
  persisted: PersistedTurnIntent,
  source: { content: string; platform?: ClientPlatform; metadata: Record<string, unknown> },
): TurnIntent {
  const meta = source.metadata;
  const platform = normalizePlatform(source.platform ?? meta.platform);
  const modelTier = readOptionalModelTier(meta);
  const localModelId = readOptionalString(meta, "localModelId");
  const cloudModelId = readOptionalString(meta, "cloudModelId");
  const context = readOptionalContext(meta);
  const attachments = readOptionalAttachments(meta);

  if (persisted.kind === "message") {
    const turnMode = readOptionalTurnMode(meta);
    const clientRequestId = readOptionalString(meta, "clientRequestId");
    return messageTurnIntent({
      content: source.content,
      platform,
      ...(turnMode ? { turnMode } : {}),
      ...(modelTier ? { modelTier } : {}),
      ...(localModelId ? { localModelId } : {}),
      ...(cloudModelId ? { cloudModelId } : {}),
      ...(context ? { context } : {}),
      ...(attachments ? { attachments } : {}),
      ...(clientRequestId ? { clientRequestId } : {}),
    });
  }

  if (persisted.kind === "opencode.command") {
    return openCodeCommandTurnIntent(
      {
        ...persisted.command,
        platform,
        ...(modelTier ? { modelTier } : {}),
        ...(localModelId ? { localModelId } : {}),
        ...(cloudModelId ? { cloudModelId } : {}),
        ...(context ? { context } : {}),
        ...(attachments ? { attachments } : {}),
      },
      persisted.approvedWorkspaceRoot,
    );
  }

  return openCodeSkillResumeTurnIntent(
    {
      id: persisted.skill.id,
      resume: true,
      platform,
      ...(modelTier ? { modelTier } : {}),
      ...(localModelId ? { localModelId } : {}),
      ...(cloudModelId ? { cloudModelId } : {}),
    },
    persisted.approvedWorkspaceRoot,
  );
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
  if (!isTurnIntent(input)) return messageTurnIntent(input);
  if (input.kind === "message") return normalizeMessageIntent(input);
  if (input.kind === "opencode.command") return normalizeCommandIntent(input);
  return normalizeSkillIntent(input);
}

/**
 * Restores a persisted intent. Rows written before `turnIntent` existed fall
 * back to the legacy metadata/send-message fields.
 */
export function parseTurnIntent(value: unknown): TurnIntent | null {
  if (!isTurnIntent(value)) return null;
  if (value.kind === "message") {
    const { kind: _kind, ...rest } = value;
    return messageTurnIntent({ ...rest, platform: normalizePlatform(value.platform) });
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
