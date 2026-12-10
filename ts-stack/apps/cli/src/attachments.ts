import path from "node:path";
import type { ChatAttachment } from "@matrix-agent/shared-types";

const FALLBACK_MIME = "application/octet-stream";

export async function loadChatAttachments(paths: string[]): Promise<ChatAttachment[]> {
  const attachments: ChatAttachment[] = [];
  for (const filePath of paths.slice(0, 10)) {
    try {
      const file = Bun.file(filePath);
      if (!(await file.exists())) continue;
      if (file.size > 10 * 1024 * 1024) {
        console.warn(`[Matrix Agent] Skipping attachment over 10MB: ${filePath}`);
        continue;
      }
      // Bun resolves the MIME type from extension/content natively.
      const mime = file.type || FALLBACK_MIME;
      const bytes = new Uint8Array(await file.arrayBuffer());
      attachments.push({
        name: path.basename(filePath),
        mime,
        data: Buffer.from(bytes).toString("base64"),
        size: file.size,
      });
    } catch (err) {
      console.warn(
        `[Matrix Agent] Failed to attach ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return attachments;
}
