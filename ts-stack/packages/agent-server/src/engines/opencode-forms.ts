import type { FormRequest } from "@matrix-agent/shared-types";
import type { FormInfo, OpenCodeClient } from "@opencode/client";

/**
 * Normalizes an OpenCode form payload into Matrix's `FormRequest` shape.
 * Event payloads arrive as raw records; list responses use the SDK `FormInfo`.
 */
export function mapOpencodeForm(form: FormInfo | Record<string, unknown>): FormRequest {
  const record = form as Record<string, unknown>;
  const fields = Array.isArray(record.fields) ? (record.fields as FormRequest["fields"]) : [];
  return {
    id: String(record.id ?? crypto.randomUUID()),
    sessionId: String(record.sessionID ?? ""),
    title: String(record.title ?? "Question"),
    fields,
  };
}

export async function listOpenCodeForms(
  client: OpenCodeClient,
  sessionId: string,
  remoteSessionId: string,
): Promise<FormRequest[]> {
  const forms = await client.session.form.list({ sessionID: remoteSessionId });
  return forms.map((form) => ({ ...mapOpencodeForm(form), sessionId }));
}

export async function replyOpenCodeForm(
  client: OpenCodeClient,
  remoteSessionId: string,
  formId: string,
  answer: Record<string, string | number | boolean | string[]>,
): Promise<void> {
  await client.session.form.reply({
    sessionID: remoteSessionId,
    formID: formId,
    answer,
  });
}

export async function cancelOpenCodeForm(
  client: OpenCodeClient,
  remoteSessionId: string,
  formId: string,
  message?: string,
): Promise<void> {
  await client.session.form.cancel({
    sessionID: remoteSessionId,
    formID: formId,
    ...(message ? { message } : {}),
  });
}
