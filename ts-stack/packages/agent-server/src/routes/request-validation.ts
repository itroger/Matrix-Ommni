import type { Context } from "hono";

export const MAX_MESSAGE_CONTENT_LENGTH = 500_000;
export const MAX_ATTACHMENT_BASE64_LENGTH = 15 * 1024 * 1024;
export const MAX_TOTAL_ATTACHMENTS_BASE64_LENGTH = 30 * 1024 * 1024;
export const SAFE_MIME_REGEX =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

export async function readJsonBody(
  c: Context,
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

export interface AttachmentLike {
  name: string;
  mime: string;
  data: string;
}

/**
 * Shared attachment validation for message dispatch and OpenCode native
 * command routes. Returns a client-facing error message, or `null` when valid.
 */
export function validateAttachments(
  attachments: readonly AttachmentLike[] | undefined,
): string | null {
  let totalAttachmentBytes = 0;
  for (const attachment of attachments ?? []) {
    const mime = attachment.mime.trim();
    if (!SAFE_MIME_REGEX.test(mime)) {
      return `Invalid attachment MIME type: ${attachment.mime}`;
    }
    if (mime.toLowerCase() === "image/svg+xml") {
      return "SVG attachments are not permitted";
    }
    if (attachment.data.length > MAX_ATTACHMENT_BASE64_LENGTH) {
      return `Attachment "${attachment.name}" exceeds maximum allowed size`;
    }
    totalAttachmentBytes += attachment.data.length;
    if (totalAttachmentBytes > MAX_TOTAL_ATTACHMENTS_BASE64_LENGTH) {
      return "Total attachments size exceeds maximum allowed limit";
    }
  }
  return null;
}
