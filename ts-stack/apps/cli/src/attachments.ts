import path from "node:path";
import type { ChatAttachment } from "@matrix-agent/shared-types";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".md": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".html": "text/html",
  ".css": "text/css",
  ".sh": "text/x-shellscript",
  ".yaml": "text/yaml",
  ".yml": "text/yaml",
};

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
      const bytes = new Uint8Array(await file.arrayBuffer());
      attachments.push({
        name: path.basename(filePath),
        mime: MIME_BY_EXT[path.extname(filePath).toLowerCase()] ?? "application/octet-stream",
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
