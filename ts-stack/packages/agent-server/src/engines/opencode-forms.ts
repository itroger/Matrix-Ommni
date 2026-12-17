import type { FormRequest } from "@matrix-agent/shared-types";
import type { FormInfo } from "@opencode/client";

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
