import { createHash } from "node:crypto";
import {
  convertMessages,
  type MastraDBMessage,
  type MastraMessageV1,
} from "@mastra/core/agent/message-list";
import type { MatrixPostgresStore, ResolvedModel } from "@matrix-agent/core-infra";
import type {
  ClientPlatform,
  SendMessageRequest,
  Session,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import type { UserContent } from "ai";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import { ensureAssistantParts } from "../../engines/assistant-parts.ts";
import type { GuardrailTripwireInfo } from "../../guardrails/mastra-guardrails.ts";
import type { StructuredOutputUsage } from "../context/turn-context.ts";
import type { CollectedFile, CollectedSource } from "./stream-adapter.ts";

/** Hard cap on decoded textual attachment content injected into a prompt. */
const ATTACHMENT_TEXT_LIMIT = 48_000;

export type MastraMessageTextMode = "memory" | "guardrail";

type MastraTextMessage = MastraDBMessage | MastraMessageV1;

/**
 * Normalizes legacy Mastra content objects that predate the `format: 2`
 * marker so the public `convertMessages` API can still parse them.
 *
 * Maintenance note (verified against @mastra/core@1.90.0):
 * - Native gap: `convertMessages([formatlessParts]).to("AIV5.UI")` treats a
 *   content object without `format: 2` as unknown and returns empty parts.
 * - Matrix scenario: historical rows persisted before Mastra V2 formatting must
 *   remain readable for memory recall and guardrail checks.
 * - Delete when native `convertMessages` recognizes formatless content.parts.
 * - Regression tests: tests/mastra-message-text.test.ts
 *   ("historical V1 arrays and formatless content objects remain readable").
 */
function toConvertibleMessage(message: MastraTextMessage): MastraTextMessage {
  const content = message.content;
  if (
    !content ||
    typeof content !== "object" ||
    Array.isArray(content) ||
    !Array.isArray(content.parts) ||
    ("format" in content && content.format === 2)
  ) {
    return message;
  }
  return {
    ...(message as MastraDBMessage),
    content: {
      ...(content as MastraDBMessage["content"]),
      format: 2,
      parts: content.parts,
    },
  };
}

/**
 * Single extraction point for user-visible Mastra message text.
 *
 * Native `convertMessages(...).to("AIV5.UI")` handles v2 parts, legacy string /
 * CoreMessage content, content.content fallbacks, and keeps reasoning, tool,
 * file/image, signal, and system messages out of the text projection.
 *
 * Matrix keeps two consumer-specific whitespace contracts:
 * - memory: text parts are newline-joined and outer whitespace trimmed;
 * - guardrail: text parts are concatenated without separators or trimming so
 *   whitespace-only input and redaction boundaries are preserved.
 */
export function extractMastraMessageText(
  message: MastraTextMessage | undefined,
  mode: MastraMessageTextMode = "memory",
): string {
  if (!message) return "";
  if (message.role === "system" || message.role === "signal" || message.role === "tool") {
    return "";
  }

  const content = message.content;
  if (!content) return "";
  if (typeof content === "string") return content;

  if (typeof content === "object" && !Array.isArray(content)) {
    const legacyContent = (content as { content?: unknown }).content;
    if (typeof legacyContent === "string") {
      if (mode === "guardrail" || legacyContent.trim().length > 0) {
        return legacyContent;
      }
    }
  }

  const pieces: string[] = [];
  try {
    const converted = convertMessages([toConvertibleMessage(message)]).to("AIV5.UI");
    for (const uiMessage of converted) {
      for (const part of uiMessage.parts ?? []) {
        if (part.type === "text" && typeof part.text === "string") {
          pieces.push(part.text);
        }
      }
    }
  } catch {
    // Historical/incomplete messages outside Mastra's conversion schemas have
    // no user-visible text projection.
    return "";
  }
  return mode === "guardrail" ? pieces.join("") : pieces.join("\n").trim();
}

/** Guardrail compatibility entry point sharing the single extraction above. */
export function extractGuardrailMessageText(message: MastraTextMessage | undefined): string {
  return extractMastraMessageText(message, "guardrail");
}

/**
 * OpenAI-compatible providers routed by ModelRouter that cannot accept image parts.
 * `"mlx-vlm"` is intentionally absent: it is the local vision channel.
 */
const VISION_UNSUPPORTED_PROVIDERS: ReadonlySet<string> = new Set(["mlx", "deepseek"]);

/** MIME patterns whose payloads can be safely decoded and inlined as prompt text. */
const TEXTUAL_MIME_PATTERNS: RegExp[] = [
  /^text\//,
  /^application\/(json|xml|javascript|typescript|x-yaml|x-sh|toml)$/,
  /^\w+\/(json|xml|yaml|csv)$/,
];

function isTextualMime(mime: string): boolean {
  const normalized = mime.toLowerCase();
  return TEXTUAL_MIME_PATTERNS.some((pattern) => pattern.test(normalized));
}

function formatAttachmentBytes(bytes = 0): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)}MB`
    : `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

export function buildApprovalScope(args: Record<string, unknown>): string {
  const canonical = JSON.stringify(
    Object.keys(args)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = args[key];
        return acc;
      }, {}),
  );
  if (canonical.length <= 256) return canonical;
  return `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
}

/**
 * Builds the multimodal user content (text + image/file parts) for the
 * current turn. Returns null when the turn carries no attachments, in which
 * case the plain sanitized text message is used unchanged.
 */
export function buildUserContentWithAttachments(
  input: SendMessageRequest,
  provider: string,
): UserContent | null {
  const attachments = input.attachments ?? [];
  if (attachments.length === 0) return null;

  const supportsVision = !VISION_UNSUPPORTED_PROVIDERS.has(provider);
  const parts: UserContent = [];
  const text = input.content.trim();
  if (text) {
    parts.push({ type: "text", text });
  }

  for (const attachment of attachments) {
    const mime = attachment.mime.toLowerCase();
    const isImage = mime.startsWith("image/");

    if (isImage && supportsVision) {
      // Send images as data-URL STRINGS, not Uint8Array: Mastra's MessageList
      // serializes `part.image.toString()` into an intermediate file part.
      parts.push({
        type: "image",
        image: `data:${mime};base64,${attachment.data}`,
        ...(mime ? { mediaType: mime } : {}),
      });
      continue;
    }

    if (isTextualMime(attachment.mime)) {
      const decoded = Buffer.from(attachment.data, "base64").toString("utf8");
      parts.push({
        type: "text",
        text:
          `[用户附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）]\n` +
          "```\n" +
          decoded.slice(0, ATTACHMENT_TEXT_LIMIT) +
          (decoded.length > ATTACHMENT_TEXT_LIMIT ? "\n…（内容过长已截断）" : "") +
          "\n```",
      });
      continue;
    }

    const isAudio = mime.startsWith("audio/");
    parts.push({
      type: "text",
      text: isImage
        ? `[图片附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）— 当前模型通道不支持图片输入，无法查看图片内容]`
        : isAudio
          ? `[音频附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）— 当前通道无法传输音频内容，请改用文字描述]`
          : `[二进制附件 ${attachment.name}（${attachment.mime}，${formatAttachmentBytes(attachment.size)}）— 无法解码为文本，模型无法读取其内容]`,
    });
  }

  return parts;
}

export interface FinalizeAssistantTurnParams {
  store: MatrixPostgresStore;
  bus: SSEEventBus;
  sessionId: string;
  mode: Session["mode"];
  platform: ClientPlatform;
  assistantMessageId: string;
  engine: "mastra" | "opencode";
  modelId: string;
  content: string;
  reasoning?: string;
  overrideParts?: TranscriptPart[];
  usage?: StructuredOutputUsage;
  extraMetadata?: Record<string, unknown>;
  extraCompletedPayload?: Record<string, unknown>;
  forcePersist?: boolean;
  includeModeInCompleted?: boolean;
  signal?: AbortSignal;
}

/**
 * Single unified persistence + SSE completion entrypoint for all assistant
 * turns across both Mastra (ordinary Chat/Code + ephemeral OpenCode tool
 * delegations) and explicit native OpenCode routes.
 *
 * Authority boundary:
 * - `@mastra/memory` owns LLM conversation history, Working Memory, and
 *   Observational Memory (persisted natively by `Agent.stream()`).
 * - `MatrixPostgresStore` owns product UI transcripts, ordered `TranscriptPart`
 *   snapshots, attachments, diffs, and multi-device sync state.
 */
export async function finalizeAndPersistAssistantTurn(
  params: FinalizeAssistantTurnParams,
): Promise<{ parts: TranscriptPart[]; persisted: boolean }> {
  const {
    store,
    bus,
    sessionId,
    mode,
    platform,
    assistantMessageId,
    engine,
    modelId,
    content,
    reasoning = "",
    overrideParts,
    usage,
    extraMetadata,
    extraCompletedPayload,
    forcePersist = false,
    includeModeInCompleted = false,
    signal,
  } = params;

  if (signal?.aborted) {
    // A stopped turn must not persist or broadcast a completion: the
    // stopped-turn finalizer owns interrupted output end to end.
    return { parts: [], persisted: false };
  }

  const liveSnap = bus.getActiveStream(sessionId);
  const resolvedReasoning = reasoning || liveSnap?.reasoning || "";
  const parts = ensureAssistantParts({
    id: assistantMessageId,
    parts: overrideParts && overrideParts.length > 0 ? overrideParts : (liveSnap?.parts ?? []),
    content,
    reasoning: resolvedReasoning,
    tools: liveSnap?.tools ?? [],
  });
  const hasTurnContent =
    content.trim().length > 0 ||
    parts.length > 0 ||
    resolvedReasoning.trim().length > 0 ||
    forcePersist;

  if (hasTurnContent) {
    await store.appendMessage({
      sessionId,
      role: "assistant",
      mode,
      platform,
      content,
      metadata: {
        engine,
        turnId: assistantMessageId,
        ...(engine === "opencode" ? { executionScope: "persistent" } : {}),
        modelId,
        ...(extraMetadata ?? {}),
        ...(liveSnap?.diffs.length ? { diffs: liveSnap.diffs } : {}),
        ...(usage !== undefined ? { usage } : {}),
        ...(parts.length ? { parts, partsVersion: 1 } : {}),
      },
    });
  }

  bus.emit(sessionId, "message.completed", {
    ...(includeModeInCompleted ? { mode } : {}),
    messageId: assistantMessageId,
    engine,
    modelId,
    content,
    ...(usage !== undefined ? { usage } : {}),
    ...(parts.length ? { parts } : {}),
    ...(resolvedReasoning ? { reasoning: resolvedReasoning } : {}),
    ...(extraCompletedPayload ?? {}),
  });

  return { parts, persisted: hasTurnContent };
}

export interface PersistAssistantTurnParams {
  store: MatrixPostgresStore;
  bus: SSEEventBus;
  session: Session;
  input: SendMessageRequest;
  assistantMessageId: string;
  resolved: ResolvedModel;
  pupAutoImage: boolean;
  fullText: string;
  fullReasoning: string;
  delegatedTo?: string;
  usage?: StructuredOutputUsage;
  stepCount: number;
  finishReason?: string;
  tripwireInfo?: GuardrailTripwireInfo;
  collectedSources: CollectedSource[];
  collectedFiles: CollectedFile[];
  signal?: AbortSignal;
}

/**
 * Persists a finished Mastra assistant turn into `MatrixPostgresStore` and
 * broadcasts `message.completed` through the unified finalizer.
 */
export async function persistAndCompleteAssistantMessage(
  params: PersistAssistantTurnParams,
): Promise<void> {
  const {
    store,
    bus,
    session,
    input,
    assistantMessageId,
    resolved,
    pupAutoImage,
    fullText,
    fullReasoning,
    delegatedTo,
    usage,
    stepCount,
    finishReason,
    tripwireInfo,
    collectedSources,
    collectedFiles,
    signal,
  } = params;

  const persistedContent = pupAutoImage ? "" : fullText;
  const persistedReasoning = pupAutoImage ? "" : fullReasoning;

  await finalizeAndPersistAssistantTurn({
    store,
    bus,
    sessionId: session.id,
    mode: session.mode,
    platform: input.platform,
    assistantMessageId,
    engine: "mastra",
    modelId: resolved.modelId,
    content: persistedContent,
    reasoning: persistedReasoning,
    usage,
    includeModeInCompleted: true,
    signal,
    extraMetadata: {
      turnMode: input.turnMode ?? session.mode,
      ...(delegatedTo ? { delegatedTo, delegationScope: "task" } : {}),
      provider: resolved.provider,
      memoryEngine: "@mastra/memory",
      ...(stepCount > 0 ? { steps: stepCount } : {}),
      ...(finishReason ? { finishReason } : {}),
      ...(tripwireInfo ? { tripwire: tripwireInfo } : {}),
      ...(collectedSources.length > 0 ? { sources: collectedSources } : {}),
      ...(collectedFiles.length > 0 ? { files: collectedFiles } : {}),
    },
  });
}

export interface PersistOpenCodeTurnParams {
  store: MatrixPostgresStore;
  bus: SSEEventBus;
  session: Session;
  platform: ClientPlatform;
  assistantMessageId: string;
  workspacePath: string;
  modelId: string;
  opencodeVersion?: string;
  result: {
    text: string;
    reasoning: string;
    parts: TranscriptPart[];
    authoritative: boolean;
    finish?: string;
    error?: { type: string; message: string };
    interrupted: boolean;
    usage?: StructuredOutputUsage;
  };
  extraMetadata?: Record<string, unknown>;
  signal?: AbortSignal;
}

/**
 * Persists a finished native OpenCode command/skill turn into
 * `MatrixPostgresStore` and broadcasts `message.completed` through the same
 * unified finalizer used by Mastra turns.
 */
export async function persistAndCompleteOpenCodeMessage(
  params: PersistOpenCodeTurnParams,
): Promise<void> {
  const {
    store,
    bus,
    session,
    platform,
    assistantMessageId,
    workspacePath,
    modelId,
    opencodeVersion,
    result,
    extraMetadata,
    signal,
  } = params;

  if (signal?.aborted) return;

  const liveSnap = bus.getActiveStream(session.id);
  const fullText =
    result.text.trim().length > 0
      ? result.text
      : result.authoritative
        ? ""
        : (liveSnap?.content ?? "");

  const provisionalParts = ensureAssistantParts({
    id: assistantMessageId,
    parts: result.parts.length > 0 ? result.parts : (liveSnap?.parts ?? []),
    content: fullText,
    reasoning: result.reasoning || liveSnap?.reasoning || "",
    tools: liveSnap?.tools ?? [],
  });
  const hasTextPart = provisionalParts.some((part) => part.kind === "text");

  await finalizeAndPersistAssistantTurn({
    store,
    bus,
    sessionId: session.id,
    mode: "code",
    platform,
    assistantMessageId,
    engine: "opencode",
    modelId,
    content: fullText,
    reasoning: result.reasoning,
    overrideParts: result.parts,
    usage: result.usage,
    forcePersist: Boolean(result.error),
    signal,
    extraMetadata: {
      workspacePath,
      opencodeServerUsed: true,
      opencodeVersion: opencodeVersion ?? "2.x",
      ...(extraMetadata ?? {}),
      ...(result.finish ? { finish: result.finish } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.interrupted ? { interrupted: true } : {}),
      ...(!hasTextPart && !result.error && !result.interrupted && provisionalParts.length
        ? { noText: true }
        : {}),
    },
    extraCompletedPayload: {
      ...(result.finish ? { finish: result.finish } : {}),
      ...(result.error ? { error: result.error } : {}),
      ...(result.interrupted ? { interrupted: true } : {}),
    },
  });
}
