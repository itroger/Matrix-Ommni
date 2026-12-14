import { createHash } from "node:crypto";
import type { UserContent } from "ai";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import type { MatrixPostgresStore, ResolvedModel } from "@matrix-agent/core-infra";
import type { SSEEventBus } from "../../bus/sse-bus.ts";
import type { GuardrailTripwireInfo } from "../../guardrails/mastra-guardrails.ts";
import { ensureAssistantParts } from "../../engines/assistant-parts.ts";
import type { StructuredOutputUsage } from "../context/turn-context.ts";
import type { CollectedFile, CollectedSource } from "./stream-adapter.ts";

/** Hard cap on decoded textual attachment content injected into a prompt. */
const ATTACHMENT_TEXT_LIMIT = 48_000;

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
 * Persists the finished assistant turn into Matrix's product store
 * (`MatrixPostgresStore`) and broadcasts `message.completed` on the SSE bus.
 *
 * Authority boundary:
 * - `@mastra/memory` owns LLM conversation history, Working Memory, and
 *   Observational Memory (persisted natively by `Agent.stream()`).
 * - `MatrixPostgresStore` owns product UI transcripts, ordered `TranscriptPart`
 *   snapshots, attachments, diffs, and multi-device sync state.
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

  if (signal?.aborted) {
    // A stopped turn must not persist or broadcast a completion: the
    // stopped-turn finalizer owns interrupted output end to end.
    return;
  }

  const liveSnap = bus.getActiveStream(session.id);
  const persistedContent = pupAutoImage ? "" : fullText;
  const parts = ensureAssistantParts({
    id: assistantMessageId,
    parts: liveSnap?.parts ?? [],
    content: persistedContent,
    reasoning: fullReasoning || liveSnap?.reasoning || "",
    tools: liveSnap?.tools ?? [],
  });
  const hasTurnContent = persistedContent.trim().length > 0 || parts.length > 0;

  if (hasTurnContent) {
    await store.appendMessage({
      sessionId: session.id,
      role: "assistant",
      mode: session.mode,
      platform: input.platform,
      content: persistedContent,
      metadata: {
        engine: "mastra",
        turnId: assistantMessageId,
        turnMode: input.turnMode ?? session.mode,
        ...(liveSnap?.diffs.length ? { diffs: liveSnap.diffs } : {}),
        ...(delegatedTo ? { delegatedTo, delegationScope: "task" } : {}),
        modelId: resolved.modelId,
        provider: resolved.provider,
        memoryEngine: "@mastra/memory",
        usage,
        ...(stepCount > 0 ? { steps: stepCount } : {}),
        ...(finishReason ? { finishReason } : {}),
        ...(tripwireInfo ? { tripwire: tripwireInfo } : {}),
        ...(collectedSources.length > 0 ? { sources: collectedSources } : {}),
        ...(collectedFiles.length > 0 ? { files: collectedFiles } : {}),
        ...(parts.length ? { parts, partsVersion: 1 } : {}),
      },
    });
  }

  bus.emit(session.id, "message.completed", {
    mode: session.mode,
    messageId: assistantMessageId,
    engine: "mastra",
    modelId: resolved.modelId,
    usage,
    ...(parts.length ? { parts } : {}),
    ...(fullReasoning ? { reasoning: fullReasoning } : {}),
  });
}
