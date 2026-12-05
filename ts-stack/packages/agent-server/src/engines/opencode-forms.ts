import type { OpenCodeClient } from "@opencode/client";
import type { FormRequest } from "@matrix-agent/shared-types";

/**
 * Normalizes an OpenCode form payload into Matrix's `FormRequest` shape.
 */
export function mapOpencodeForm(form: Record<string, unknown>): FormRequest {
  const fields = Array.isArray(form.fields) ? (form.fields as FormRequest["fields"]) : [];
  return {
    id: String(form.id ?? crypto.randomUUID()),
    sessionId: String(form.sessionID ?? ""),
    title: String(form.title ?? "Question"),
    fields,
  };
}

export async function listOpencodeForms(
  client: OpenCodeClient,
  opencodeSessionId: string,
): Promise<FormRequest[]> {
  const forms = await client.session.form.list({ sessionID: opencodeSessionId });
  return forms.map((form) => mapOpencodeForm(form as unknown as Record<string, unknown>));
}

export async function replyOpencodeForm(
  client: OpenCodeClient,
  opencodeSessionId: string,
  formId: string,
  answer: Record<string, string | number | boolean | string[]>,
): Promise<void> {
  await client.session.form.reply({
    sessionID: opencodeSessionId,
    formID: formId,
    answer,
  });
}

export async function cancelOpencodeForm(
  client: OpenCodeClient,
  opencodeSessionId: string,
  formId: string,
  message?: string,
): Promise<void> {
  await client.session.form.cancel({
    sessionID: opencodeSessionId,
    formID: formId,
    ...(message ? { message } : {}),
  });
}
