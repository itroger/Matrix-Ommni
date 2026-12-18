import { describe, expect, test } from "bun:test";
import type { ChatAttachment, Message } from "@matrix-agent/shared-types";
import {
  messageTurnIntent,
  openCodeCommandTurnIntent,
  openCodeSkillResumeTurnIntent,
  parseTurnIntent,
} from "../src/turns/intent.ts";
import { buildUserMessageMetadata } from "../src/turns/message-metadata.ts";
import { recoverTurnIntent, turnIntentFingerprint } from "../src/turns/turn-queue-durable.ts";

const LARGE_ATTACHMENT_DATA = "A".repeat(512 * 1024);

function largeAttachment(): ChatAttachment {
  return {
    name: "large.txt",
    mime: "text/plain",
    data: LARGE_ATTACHMENT_DATA,
    size: LARGE_ATTACHMENT_DATA.length,
  };
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function asUserMessage(
  intent: { content: string; platform?: string },
  metadata: Record<string, unknown>,
): Message {
  return {
    id: "msg-user",
    sessionId: "sess-1",
    role: "user",
    mode: "code",
    ...(intent.platform ? { platform: intent.platform as Message["platform"] } : {}),
    content: intent.content,
    metadata,
    createdAt: new Date(0).toISOString(),
  };
}

describe("canonical messages.metadata and TurnIntent persistence", () => {
  test("stores a large attachment once for an ordinary message and recovers the full intent", () => {
    const attachment = largeAttachment();
    const intent = messageTurnIntent({
      content: "分析这个大附件",
      platform: "web",
      turnMode: "image",
      modelTier: "cloud-fast",
      localModelId: "local-model-a",
      cloudModelId: "cloud-model-b",
      context: { selectedText: "CTX-MARKER" },
      attachments: [attachment],
      clientRequestId: "large-attachment-req",
    });
    const metadata = buildUserMessageMetadata(intent, "turn-large", "queued", {
      enqueuedAt: "2026-12-18T00:00:00.000Z",
      clientRequestId: "large-attachment-req",
    });

    expect(metadata).toMatchObject({
      engine: "mastra",
      turnId: "turn-large",
      turnState: "queued",
      turnMode: "image",
      modelTier: "cloud-fast",
      localModelId: "local-model-a",
      cloudModelId: "cloud-model-b",
      clientRequestId: "large-attachment-req",
      attachments: [attachment],
    });
    expect(metadata.turnIntent).toEqual({ kind: "message" });
    expect("content" in metadata).toBe(false);
    expect(metadata.context).toEqual({ selectedText: "CTX-MARKER" });

    const serialized = JSON.stringify(metadata);
    expect(occurrences(serialized, LARGE_ATTACHMENT_DATA)).toBe(1);
    expect(occurrences(serialized, "CTX-MARKER")).toBe(1);
    expect(serialized.length).toBeLessThan(LARGE_ATTACHMENT_DATA.length + 2048);

    const recovered = recoverTurnIntent(asUserMessage(intent, metadata));
    expect(recovered).toEqual(intent);
    expect(turnIntentFingerprint(recovered)).toBe(turnIntentFingerprint(intent));
  });

  test("keeps ordinary message content/model/context canonical and recovers defaults", () => {
    const intent = messageTurnIntent({
      content: "普通消息",
      platform: "cli",
      modelTier: "local",
      localModelId: "mlx-local",
      context: { activeFilePath: "src/main.ts", cursorLine: 7 },
    });
    const metadata = buildUserMessageMetadata(intent, "turn-normal", "running");

    expect(intent.turnMode).toBe("chat");
    expect(metadata.turnIntent).toEqual({ kind: "message" });
    expect("content" in metadata).toBe(false);
    expect(metadata).toMatchObject({
      engine: "mastra",
      turnId: "turn-normal",
      turnState: "running",
      turnMode: "chat",
      modelTier: "local",
      localModelId: "mlx-local",
      context: { activeFilePath: "src/main.ts", cursorLine: 7 },
    });
    expect(JSON.stringify(metadata)).not.toContain("普通消息");
    expect(occurrences(JSON.stringify(metadata), "mlx-local")).toBe(1);
    const recovered = recoverTurnIntent(asUserMessage(intent, metadata));
    expect(recovered).toEqual(intent);
    expect(turnIntentFingerprint(recovered)).toBe(turnIntentFingerprint(intent));
  });

  test("stores OpenCode Command attachments/context/model config once and recovers every field", () => {
    const attachment = largeAttachment();
    const intent = openCodeCommandTurnIntent(
      {
        name: "/review",
        text: "src/app.ts",
        platform: "web",
        modelTier: "cloud-fast",
        localModelId: "local-command-model",
        cloudModelId: "cloud-command-model",
        context: { activeFilePath: "src/app.ts", cursorLine: 12 },
        attachments: [attachment],
        files: [{ uri: "file:///src/app.ts", name: "app.ts" }],
        agents: [{ name: "reviewer" }],
        skills: [{ id: "tdd" }],
        delivery: "queue",
      },
      "/canonical/workspace",
    );
    const metadata = buildUserMessageMetadata(intent, "turn-command", "queued", {
      enqueuedAt: "2026-12-18T00:00:00.000Z",
    });

    expect(metadata).toMatchObject({
      engine: "opencode",
      executionScope: "persistent",
      turnId: "turn-command",
      turnState: "queued",
      modelTier: "cloud-fast",
      localModelId: "local-command-model",
      cloudModelId: "cloud-command-model",
      context: { activeFilePath: "src/app.ts", cursorLine: 12 },
      attachments: [attachment],
    });
    expect("opencodeCommand" in metadata).toBe(false);
    expect("content" in metadata).toBe(false);
    expect(metadata.turnIntent).toEqual({
      kind: "opencode.command",
      command: {
        name: "review",
        text: "src/app.ts",
        files: [{ uri: "file:///src/app.ts", name: "app.ts" }],
        agents: [{ name: "reviewer" }],
        skills: [{ id: "tdd" }],
        delivery: "queue",
      },
      approvedWorkspaceRoot: "/canonical/workspace",
    });

    const serialized = JSON.stringify(metadata);
    expect(occurrences(serialized, LARGE_ATTACHMENT_DATA)).toBe(1);
    expect(occurrences(serialized, "local-command-model")).toBe(1);
    expect(serialized.length).toBeLessThan(LARGE_ATTACHMENT_DATA.length + 4096);
    const recovered = recoverTurnIntent(asUserMessage(intent, metadata));
    expect(recovered).toEqual(intent);
    expect(turnIntentFingerprint(recovered)).toBe(turnIntentFingerprint(intent));
  });

  test("stores Skill Resume model config once and recovers the full skill intent", () => {
    const intent = openCodeSkillResumeTurnIntent(
      {
        id: "tdd",
        resume: false,
        platform: "macos",
        modelTier: "cloud-fast",
        localModelId: "local-skill-model",
        cloudModelId: "cloud-skill-model",
      },
      "/canonical/skill-workspace",
    );
    const metadata = buildUserMessageMetadata(intent, "turn-skill", "queued", {
      enqueuedAt: "2026-12-18T00:00:00.000Z",
    });

    expect(metadata).toMatchObject({
      engine: "opencode",
      executionScope: "persistent",
      turnId: "turn-skill",
      turnState: "queued",
      modelTier: "cloud-fast",
      localModelId: "local-skill-model",
      cloudModelId: "cloud-skill-model",
    });
    expect("opencodeSkill" in metadata).toBe(false);
    expect("content" in metadata).toBe(false);
    expect(metadata.turnIntent).toEqual({
      kind: "opencode.skill",
      skill: { id: "tdd" },
      approvedWorkspaceRoot: "/canonical/skill-workspace",
    });
    expect(occurrences(JSON.stringify(metadata), "local-skill-model")).toBe(1);
    const recovered = recoverTurnIntent(asUserMessage(intent, metadata));
    expect(recovered).toEqual(intent);
    expect(turnIntentFingerprint(recovered)).toBe(turnIntentFingerprint(intent));
  });

  test("recovers historical full TurnIntent rows and legacy metadata without turnIntent", () => {
    const attachment = largeAttachment();
    const legacyMessageIntent = messageTurnIntent({
      content: "legacy message",
      platform: "web",
      turnMode: "code",
      modelTier: "local",
      localModelId: "legacy-local",
      context: { selectedText: "legacy context" },
      attachments: [attachment],
    });
    const legacyMessageRow = asUserMessage(legacyMessageIntent, {
      engine: "mastra",
      turnId: "legacy-turn",
      turnState: "queued",
      turnIntent: JSON.parse(JSON.stringify(legacyMessageIntent)),
      // Old duplicated top-level fields must not override the stored intent.
      modelTier: "cloud-fast",
      attachments: [],
    });
    expect(recoverTurnIntent(legacyMessageRow)).toEqual(legacyMessageIntent);

    const legacyCommandIntent = openCodeCommandTurnIntent(
      {
        name: "review",
        text: "src/legacy.ts",
        platform: "web",
        modelTier: "local",
        localModelId: "legacy-command-model",
        context: { activeFilePath: "src/legacy.ts" },
        attachments: [attachment],
      },
      "/canonical/legacy-workspace",
    );
    const legacyCommandRow = asUserMessage(legacyCommandIntent, {
      engine: "opencode",
      executionScope: "persistent",
      turnId: "legacy-command",
      turnState: "queued",
      turnIntent: JSON.parse(JSON.stringify(legacyCommandIntent)),
      opencodeCommand: { name: "review", text: "src/legacy.ts" },
      attachments: [attachment],
    });
    expect(recoverTurnIntent(legacyCommandRow)).toEqual(legacyCommandIntent);

    const legacyMetadataCommand = asUserMessage(
      { content: "/review src/old.ts", platform: "web" },
      {
        engine: "opencode",
        turnId: "legacy-metadata-command",
        turnState: "queued",
        opencodeCommand: { name: "review", text: "src/old.ts" },
        context: { activeFilePath: "src/old.ts" },
        modelTier: "local",
        localModelId: "legacy-meta-model",
        attachments: [attachment],
      },
    );
    const recoveredLegacyMetadataCommand = recoverTurnIntent(legacyMetadataCommand);
    expect(recoveredLegacyMetadataCommand).toMatchObject({
      kind: "opencode.command",
      content: "/review src/old.ts",
      platform: "web",
      modelTier: "local",
      localModelId: "legacy-meta-model",
      context: { activeFilePath: "src/old.ts" },
      attachments: [attachment],
      command: { name: "review", text: "src/old.ts" },
    });

    const legacyMetadataSkill = asUserMessage(
      { content: "[skill] tdd", platform: "cli" },
      {
        engine: "opencode",
        turnId: "legacy-metadata-skill",
        turnState: "queued",
        opencodeSkill: { id: "tdd" },
        modelTier: "cloud-fast",
      },
    );
    expect(recoverTurnIntent(legacyMetadataSkill)).toMatchObject({
      kind: "opencode.skill",
      content: "[skill] tdd",
      platform: "cli",
      modelTier: "cloud-fast",
      skill: { id: "tdd", resume: true, platform: "cli" },
    });
  });

  test("normalizes omitted and empty list fields across construction, persistence, recovery, and fingerprinting", () => {
    const baseMessage = { content: "hello", platform: "web" as const };
    const messageOmitted = messageTurnIntent(baseMessage);
    const messageEmptyAttachments = messageTurnIntent({ ...baseMessage, attachments: [] });
    expect(messageEmptyAttachments).toEqual(messageOmitted);
    expect("attachments" in messageEmptyAttachments).toBe(false);
    expect(turnIntentFingerprint(messageEmptyAttachments)).toBe(
      turnIntentFingerprint(messageOmitted),
    );

    const emptyMetadata = buildUserMessageMetadata(messageEmptyAttachments, "turn-empty", "queued");
    expect("attachments" in emptyMetadata).toBe(false);
    const recoveredEmpty = recoverTurnIntent(asUserMessage(messageOmitted, emptyMetadata));
    expect(recoveredEmpty).toEqual(messageOmitted);
    expect(turnIntentFingerprint(recoveredEmpty)).toBe(turnIntentFingerprint(messageOmitted));

    const attachment: ChatAttachment = {
      name: "note.txt",
      mime: "text/plain",
      data: "aGVsbG8=",
      size: 5,
    };
    const withAttachment = messageTurnIntent({ ...baseMessage, attachments: [attachment] });
    const withSameAttachment = messageTurnIntent({ ...baseMessage, attachments: [attachment] });
    expect(turnIntentFingerprint(withAttachment)).toBe(turnIntentFingerprint(withSameAttachment));
    expect(turnIntentFingerprint(withAttachment)).not.toBe(turnIntentFingerprint(messageOmitted));
    const attachmentMetadata = buildUserMessageMetadata(withAttachment, "turn-attach", "queued");
    expect(attachmentMetadata.attachments).toEqual([attachment]);
    const recoveredAttachment = recoverTurnIntent(
      asUserMessage(withAttachment, attachmentMetadata),
    );
    expect(recoveredAttachment).toEqual(withAttachment);
    expect(turnIntentFingerprint(recoveredAttachment)).toBe(turnIntentFingerprint(withAttachment));

    const commandOmitted = openCodeCommandTurnIntent(
      { name: "/review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    const commandEmptyLists = openCodeCommandTurnIntent(
      {
        name: "/review",
        text: "src/app.ts",
        platform: "web",
        attachments: [],
        files: [],
        agents: [],
        skills: [],
      },
      "/ws/a",
    );
    expect(commandEmptyLists).toEqual(commandOmitted);
    expect(turnIntentFingerprint(commandEmptyLists)).toBe(turnIntentFingerprint(commandOmitted));
    const commandMetadata = buildUserMessageMetadata(
      commandEmptyLists,
      "turn-command-empty",
      "queued",
    );
    expect(commandMetadata).not.toHaveProperty("attachments");
    expect(commandMetadata.turnIntent).toEqual({
      kind: "opencode.command",
      command: { name: "review", text: "src/app.ts" },
      approvedWorkspaceRoot: "/ws/a",
    });
    const recoveredCommand = recoverTurnIntent(asUserMessage(commandOmitted, commandMetadata));
    expect(recoveredCommand).toEqual(commandOmitted);
    expect(turnIntentFingerprint(recoveredCommand)).toBe(turnIntentFingerprint(commandOmitted));

    const commandNonEmpty = openCodeCommandTurnIntent(
      {
        name: "/review",
        text: "src/app.ts",
        platform: "web",
        attachments: [attachment],
        files: [{ uri: "file:///src/app.ts", name: "app.ts" }],
        agents: [{ name: "reviewer" }],
        skills: [{ id: "tdd" }],
      },
      "/ws/a",
    );
    const commandNonEmptyMetadata = buildUserMessageMetadata(
      commandNonEmpty,
      "turn-command-nonempty",
      "queued",
    );
    const recoveredNonEmptyCommand = recoverTurnIntent(
      asUserMessage(commandNonEmpty, commandNonEmptyMetadata),
    );
    expect(recoveredNonEmptyCommand).toEqual(commandNonEmpty);
    expect(turnIntentFingerprint(recoveredNonEmptyCommand)).toBe(
      turnIntentFingerprint(commandNonEmpty),
    );

    const defaultTurnMode = messageTurnIntent({ ...baseMessage, turnMode: "chat" });
    expect(turnIntentFingerprint(defaultTurnMode)).toBe(turnIntentFingerprint(messageOmitted));

    const skillDefaultResume = openCodeSkillResumeTurnIntent(
      { id: "tdd", resume: true, platform: "cli" },
      "/ws/b",
    );
    const skillExplicitResume = openCodeSkillResumeTurnIntent(
      { id: "tdd", resume: false, platform: "cli" },
      "/ws/b",
    );
    expect(turnIntentFingerprint(skillExplicitResume)).toBe(
      turnIntentFingerprint(skillDefaultResume),
    );
  });

  test("legacy full TurnIntent rows with empty lists remain compatible with normalized retries", () => {
    const legacyMessage = {
      kind: "message",
      content: "legacy",
      platform: "web",
      turnMode: "chat",
      attachments: [],
    };
    const parsedMessage = parseTurnIntent(legacyMessage);
    expect(parsedMessage).toEqual(messageTurnIntent({ content: "legacy", platform: "web" }));
    expect(turnIntentFingerprint(parsedMessage!)).toBe(
      turnIntentFingerprint(messageTurnIntent({ content: "legacy", platform: "web" })),
    );

    const legacyCommand = {
      kind: "opencode.command",
      content: "/review src/app.ts",
      platform: "web",
      attachments: [],
      command: {
        name: "/review",
        text: "src/app.ts",
        platform: "web",
        attachments: [],
        files: [],
        agents: [],
        skills: [],
      },
      approvedWorkspaceRoot: "/ws/a",
    };
    const parsedCommand = parseTurnIntent(legacyCommand);
    expect(parsedCommand).toEqual(
      openCodeCommandTurnIntent({ name: "/review", text: "src/app.ts", platform: "web" }, "/ws/a"),
    );
    expect(turnIntentFingerprint(parsedCommand!)).toBe(
      turnIntentFingerprint(
        openCodeCommandTurnIntent(
          { name: "/review", text: "src/app.ts", platform: "web" },
          "/ws/a",
        ),
      ),
    );
  });
});
