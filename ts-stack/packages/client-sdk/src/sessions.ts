import type {
  AbortRequest,
  AbortSessionResponse,
  CreateSessionRequest,
  DeleteSessionResponse,
  FormReplyRequest,
  FormRequest,
  FormsResponse,
  InteractionMode,
  SendMessageRequest,
  SendMessageResponse,
  Session,
  SessionDetailResponse,
  SessionResponse,
  SessionsResponse,
  TruncateSessionRequest,
  TruncateSessionResponse,
} from "@matrix-agent/shared-types";
import { MATRIX_API, type OmniHttpContext, requestJson, requestVoid } from "./http.ts";

export async function createSession(
  ctx: OmniHttpContext,
  input: CreateSessionRequest,
  signal?: AbortSignal,
): Promise<Session> {
  const data = await requestJson<SessionResponse>(ctx, "createSession", `${MATRIX_API}/sessions`, {
    method: "POST",
    body: input,
    includeErrorBody: true,
    signal,
  });
  return data.session;
}

export async function listSessions(
  ctx: OmniHttpContext,
  mode?: InteractionMode,
  signal?: AbortSignal,
): Promise<Session[]> {
  const query = mode ? `?mode=${encodeURIComponent(mode)}` : "";
  const data = await requestJson<SessionsResponse>(
    ctx,
    "listSessions",
    `${MATRIX_API}/sessions${query}`,
    { signal },
  );
  return data.sessions;
}

export async function getSession(
  ctx: OmniHttpContext,
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionDetailResponse> {
  return requestJson(ctx, "getSession", `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}`, {
    signal,
  });
}

export async function renameSession(
  ctx: OmniHttpContext,
  sessionId: string,
  title: string,
  signal?: AbortSignal,
): Promise<Session> {
  const data = await requestJson<SessionResponse>(
    ctx,
    "renameSession",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}`,
    { method: "PATCH", body: { title }, includeErrorBody: true, signal },
  );
  return data.session;
}

export async function updateSessionWorkspace(
  ctx: OmniHttpContext,
  sessionId: string,
  workspacePath: string,
  signal?: AbortSignal,
): Promise<Session> {
  const data = await requestJson<SessionResponse>(
    ctx,
    "updateSessionWorkspace",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}`,
    { method: "PATCH", body: { workspacePath }, includeErrorBody: true, signal },
  );
  return data.session;
}

export async function deleteSession(
  ctx: OmniHttpContext,
  sessionId: string,
  signal?: AbortSignal,
): Promise<DeleteSessionResponse> {
  return requestJson(
    ctx,
    "deleteSession",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}`,
    { method: "DELETE", includeErrorBody: true, signal },
  );
}

export async function sendMessage(
  ctx: OmniHttpContext,
  sessionId: string,
  input: SendMessageRequest,
  signal?: AbortSignal,
): Promise<SendMessageResponse> {
  const extraHeaders: Record<string, string> = {};
  if (input.clientRequestId) {
    extraHeaders["Idempotency-Key"] = input.clientRequestId;
  }
  return requestJson(
    ctx,
    "sendMessage",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/messages`,
    {
      method: "POST",
      headers: extraHeaders,
      body: input,
      includeErrorBody: true,
      signal,
    },
  );
}

export async function abortSession(
  ctx: OmniHttpContext,
  sessionId: string,
  signal?: AbortSignal,
  options?: AbortRequest,
): Promise<AbortSessionResponse> {
  // A specified conditional-cancel target must be a non-empty string. Never
  // drop an invalid/blank target and fall through to an unconditional abort,
  // which would stop whatever turn (possibly a newer one) is active.
  const rawMessageId = options?.messageId;
  let messageId: string | undefined;
  if (rawMessageId !== undefined) {
    if (typeof rawMessageId !== "string" || rawMessageId.trim().length === 0) {
      throw new Error("abortSession messageId must be a non-empty string");
    }
    messageId = rawMessageId.trim();
  }
  return requestJson(
    ctx,
    "abortSession",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/abort`,
    {
      method: "POST",
      ...(messageId !== undefined ? { body: { messageId } } : {}),
      signal,
    },
  );
}

export async function truncateSession(
  ctx: OmniHttpContext,
  sessionId: string,
  input: TruncateSessionRequest,
  signal?: AbortSignal,
): Promise<TruncateSessionResponse> {
  return requestJson(
    ctx,
    "truncateSession",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/truncate`,
    {
      method: "POST",
      body: {
        deleteCount: input.deleteCount,
        ...(input.restoreFiles === undefined ? {} : { restoreFiles: input.restoreFiles }),
      },
      includeErrorBody: true,
      signal,
    },
  );
}

export async function listForms(
  ctx: OmniHttpContext,
  sessionId: string,
  signal?: AbortSignal,
): Promise<FormRequest[]> {
  const data = await requestJson<FormsResponse>(
    ctx,
    "listForms",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/forms`,
    { signal },
  );
  return data.forms;
}

export async function replyForm(
  ctx: OmniHttpContext,
  sessionId: string,
  formId: string,
  answer: FormReplyRequest["answer"],
  signal?: AbortSignal,
): Promise<void> {
  await requestVoid(
    ctx,
    "replyForm",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/forms/${encodeURIComponent(formId)}/reply`,
    { method: "POST", body: { answer }, includeErrorBody: true, signal },
  );
}

export async function cancelForm(
  ctx: OmniHttpContext,
  sessionId: string,
  formId: string,
  message?: string,
  signal?: AbortSignal,
): Promise<void> {
  await requestVoid(
    ctx,
    "cancelForm",
    `${MATRIX_API}/sessions/${encodeURIComponent(sessionId)}/forms/${encodeURIComponent(formId)}/cancel`,
    { method: "POST", body: message ? { message } : {}, includeErrorBody: true, signal },
  );
}
