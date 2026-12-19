/**
 * Unified Mastra `fullStream` chunk → Matrix stream event conversion.
 *
 * Matrix consumes Mastra streams in two places (the live SSE transcript
 * adapter and the Agent Network interaction-history runner). Keeping payload
 * extraction in one module guarantees both paths interpret `text-delta`,
 * tool calls/results/approvals, sources, files, tripwires, and errors
 * identically instead of duplicating `part.payload.*` parsing.
 */

export interface NormalizedSource {
  id?: string;
  sourceType?: string;
  title?: string;
  url?: string;
}

export interface NormalizedFile {
  mimeType?: string;
}

export interface NormalizedToolApproval {
  runId: string;
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface NormalizedTripwire {
  reason: string;
  processorId: string;
  retry?: boolean;
  metadata?: unknown;
}

export type MastraStreamEvent =
  | { kind: "text-delta"; text: string }
  | { kind: "reasoning-delta"; text: string }
  | {
      kind: "tool-call";
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | { kind: "tool-suspended"; runId: string; toolCallId: string; toolName: string; data: unknown }
  | {
      kind: "tool-resumed";
      runId: string;
      toolCallId: string;
      toolName: string;
      resumeKind: "suspension" | "approval";
      args: Record<string, unknown>;
      data: unknown;
    }
  | { kind: "tool-approval"; approval: NormalizedToolApproval }
  | {
      kind: "tool-result";
      toolCallId: string;
      toolName: string;
      result: unknown;
      failed: boolean;
    }
  | { kind: "step-start" }
  | { kind: "step-finish"; finishReason?: string }
  | { kind: "source"; source: NormalizedSource }
  | { kind: "file"; file: NormalizedFile }
  | { kind: "tripwire"; tripwire: NormalizedTripwire }
  | { kind: "error"; error: unknown };

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function readText(payload: Record<string, unknown>): string | undefined {
  return typeof payload.text === "string" ? payload.text : undefined;
}

function readToolArgs(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function isFailedToolResult(result: unknown, isError: unknown): boolean {
  if (isError === true) return true;
  if (result !== null && typeof result === "object" && "ok" in result) {
    return (result as { ok?: unknown }).ok === false;
  }
  return false;
}

/** Converts one raw Mastra `fullStream` chunk into a normalized Matrix event. */
export function normalizeMastraStreamChunk(rawPart: unknown): MastraStreamEvent | undefined {
  const part = asRecord(rawPart);
  const type = typeof part.type === "string" ? part.type : "";
  const payload = asRecord(part.payload);

  switch (type) {
    case "text-delta": {
      const text = readText(payload);
      return text === undefined ? undefined : { kind: "text-delta", text };
    }

    case "reasoning-delta": {
      const text = readText(payload);
      return text === undefined ? undefined : { kind: "reasoning-delta", text };
    }

    case "tool-call":
      return {
        kind: "tool-call",
        toolCallId: String(payload.toolCallId ?? ""),
        toolName: String(payload.toolName ?? ""),
        args: readToolArgs(payload.args),
      };

    case "tool-call-suspended":
      return {
        kind: "tool-suspended",
        runId: String(payload.runId ?? part.runId ?? ""),
        toolCallId: String(payload.toolCallId ?? ""),
        toolName: String(payload.toolName ?? ""),
        data: payload.suspendPayload,
      };

    case "tool-call-resumed":
      return {
        kind: "tool-resumed",
        runId: String(payload.runId ?? part.runId ?? ""),
        toolCallId: String(payload.toolCallId ?? ""),
        toolName: String(payload.toolName ?? ""),
        resumeKind: payload.kind === "approval" ? "approval" : "suspension",
        args: readToolArgs(payload.args),
        data: payload.suspendPayload,
      };

    case "tool-call-approval": {
      const toolCallId = String(payload.toolCallId ?? crypto.randomUUID());
      return {
        kind: "tool-approval",
        approval: {
          runId: String(payload.runId ?? part.runId ?? ""),
          toolCallId,
          toolName: String(payload.toolName ?? ""),
          args: readToolArgs(payload.args),
        },
      };
    }

    case "tool-result":
      return {
        kind: "tool-result",
        toolCallId: String(payload.toolCallId ?? ""),
        toolName: String(payload.toolName ?? ""),
        result: payload.result,
        failed: isFailedToolResult(payload.result, payload.isError),
      };

    case "step-start":
      return { kind: "step-start" };

    case "step-finish":
    case "finish": {
      const stepResult = asRecord(payload.stepResult);
      return {
        kind: "step-finish",
        ...(typeof stepResult.reason === "string" ? { finishReason: stepResult.reason } : {}),
      };
    }

    case "source": {
      const source: NormalizedSource = {};
      if (typeof payload.id === "string" && payload.id) source.id = payload.id;
      if (typeof payload.sourceType === "string" && payload.sourceType) {
        source.sourceType = payload.sourceType;
      }
      if (typeof payload.title === "string" && payload.title) source.title = payload.title;
      if (typeof payload.url === "string" && payload.url) source.url = payload.url;
      return { kind: "source", source };
    }

    case "file": {
      const file: NormalizedFile = {};
      if (typeof payload.mimeType === "string" && payload.mimeType) {
        file.mimeType = payload.mimeType;
      }
      return { kind: "file", file };
    }

    case "tripwire":
      return {
        kind: "tripwire",
        tripwire: {
          reason:
            typeof payload.reason === "string"
              ? payload.reason
              : "Blocked by Mastra guardrail processor",
          processorId:
            typeof payload.processorId === "string" ? payload.processorId : "guardrail-processor",
          ...(typeof payload.retry === "boolean" ? { retry: payload.retry } : {}),
          ...(payload.metadata !== undefined ? { metadata: payload.metadata } : {}),
        },
      };

    case "error":
      return { kind: "error", error: payload.error };

    default:
      return undefined;
  }
}
