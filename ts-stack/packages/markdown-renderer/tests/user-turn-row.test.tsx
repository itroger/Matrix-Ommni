import { expect, test } from "bun:test";
import type { ChatAttachment } from "@matrix-agent/shared-types";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { collectChatAttachments } from "../src/attachments.ts";
import { UserTurnRow } from "../src/turn-rows.tsx";

const imageAttachment: ChatAttachment = {
  name: "shot.png",
  mime: "image/png",
  data: "YWJj",
  size: 3,
};

const fileAttachment: ChatAttachment = {
  name: "notes.pdf",
  mime: "application/pdf",
  data: "YWJj",
  size: 2048,
};

const baseProps = {
  content: "请检查这张图片和文件",
  entryId: "user-1",
  attachments: [imageAttachment, fileAttachment],
  isRunning: false,
  isEditing: false,
  editingText: "",
  onStartEdit: () => {},
  onCancelEdit: () => {},
  onEditingTextChange: () => {},
  onCommitEdit: () => {},
  onRecall: () => {},
};

test("user prompt renders files and images above the text bubble", () => {
  const html = renderToStaticMarkup(createElement(UserTurnRow, baseProps));
  const attachmentIndex = html.indexOf('alt="shot.png"');
  const fileIndex = html.indexOf("notes.pdf");
  const textIndex = html.indexOf("请检查这张图片和文件");
  expect(attachmentIndex).toBeGreaterThan(-1);
  expect(fileIndex).toBeGreaterThan(-1);
  expect(textIndex).toBeGreaterThan(-1);
  expect(attachmentIndex).toBeLessThan(textIndex);
  expect(fileIndex).toBeLessThan(textIndex);
});

test("inline edit card only deletes existing attachments and adds new ones from the footer plus", () => {
  const html = renderToStaticMarkup(
    createElement(UserTurnRow, {
      ...baseProps,
      isEditing: true,
      editingText: baseProps.content,
      editingAttachments: [imageAttachment, fileAttachment],
      onEditingAttachmentsChange: () => {},
    }),
  );
  expect(html).toContain('aria-label="删除附件 shot.png"');
  expect(html).toContain('aria-label="删除附件 notes.pdf"');
  expect(html).not.toContain("替换附件");
  expect(html).not.toContain("添加文件");
  expect(html).toContain('aria-label="新增附件"');
  // Delete controls live with the chips above the textarea; the "+" add
  // button sits in the footer just before the regenerate hint.
  expect(html.indexOf('aria-label="删除附件 shot.png"')).toBeLessThan(html.indexOf("<textarea"));
  const addIndex = html.indexOf('aria-label="新增附件"');
  expect(addIndex).toBeGreaterThan(html.indexOf("<textarea"));
  expect(addIndex).toBeLessThan(html.indexOf("修改后将重新生成此条及之后的回复"));
});

test("attachment limits apply before reading files", async () => {
  const existing = Array.from({ length: 10 }, () => fileAttachment);
  const blocked = await collectChatAttachments(
    [new File(["x"], "extra.txt", { type: "text/plain" })],
    existing,
  );
  expect(blocked.accepted).toEqual([]);
  expect(blocked.error).toBe("最多附加 10 个文件");

  const oversizedTotal = [
    { ...fileAttachment, size: 1024 },
    { ...fileAttachment, size: 20 * 1024 * 1024 },
  ];
  const addition = { name: "big.bin", size: 6 * 1024 * 1024 } as File;
  const rejectedAdd = await collectChatAttachments([addition], oversizedTotal);
  expect(rejectedAdd.accepted).toEqual([]);
  expect(rejectedAdd.error).toBe("附件总大小不能超过 25MB");
});
