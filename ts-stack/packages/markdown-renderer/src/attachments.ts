import type { ChatAttachment } from "@matrix-agent/shared-types";

export const MAX_CHAT_ATTACHMENTS = 10;
export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_CHAT_ATTACHMENTS_TOTAL_BYTES = 25 * 1024 * 1024;

export function isImageAttachment(attachment: Pick<ChatAttachment, "mime">): boolean {
  return attachment.mime.startsWith("image/") && !attachment.mime.toLowerCase().includes("svg");
}

export function formatAttachmentSize(bytes = 0): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Reads a browser File into the base64 wire payload used by chat attachments. */
export function readChatAttachment(file: File): Promise<ChatAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("读取附件失败"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (comma === -1) {
        reject(new Error("附件编码失败"));
        return;
      }
      resolve({
        name: file.name,
        mime: file.type || "application/octet-stream",
        data: result.slice(comma + 1),
        size: file.size,
      });
    };
    reader.readAsDataURL(file);
  });
}

export interface CollectedChatAttachments {
  accepted: ChatAttachment[];
  error: string | null;
}

/**
 * Appends files to an existing attachment list while enforcing the shared
 * 10-file / 10MB-per-file / 25MB-total limits used by the composer and inline
 * prompt editor.
 */
export async function collectChatAttachments(
  files: Iterable<File>,
  existing: Array<Pick<ChatAttachment, "size">>,
): Promise<CollectedChatAttachments> {
  let total = existing.reduce((sum, item) => sum + (item.size ?? 0), 0);
  let error: string | null = null;
  const accepted: ChatAttachment[] = [];
  for (const file of files) {
    if (existing.length + accepted.length >= MAX_CHAT_ATTACHMENTS) {
      error = "最多附加 10 个文件";
      break;
    }
    if (file.size > MAX_CHAT_ATTACHMENT_BYTES) {
      error = `${file.name} 超过 10MB`;
      continue;
    }
    total += file.size;
    if (total > MAX_CHAT_ATTACHMENTS_TOTAL_BYTES) {
      error = "附件总大小不能超过 25MB";
      break;
    }
    try {
      accepted.push(await readChatAttachment(file));
    } catch (err) {
      error = err instanceof Error ? err.message : "读取附件失败";
    }
  }
  return { accepted, error };
}
