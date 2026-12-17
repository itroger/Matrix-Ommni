import { z } from "zod";
import {
  ChatAttachmentSchema,
  ClientPlatformSchema,
  ModelTierSchema,
  PromptContextSchema,
} from "./generated/contracts.ts";

/**
 * OpenCode 2.x capability & session-action wire schemas shared between
 * `agent-server`, `client-sdk`, and TS frontends.
 */

export const OpenCodeCommandInfoSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
});
export type OpenCodeCommandInfo = z.infer<typeof OpenCodeCommandInfoSchema>;

export const OpenCodeSkillInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  autoinvoke: z.boolean().optional(),
  path: z.string(),
  content: z.string(),
});
export type OpenCodeSkillInfo = z.infer<typeof OpenCodeSkillInfoSchema>;

export const OpenCodeReferenceSourceSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("local"),
    path: z.string(),
  }),
  z.object({
    type: z.literal("git"),
    repository: z.string(),
    branch: z.string().optional(),
  }),
]);
export type OpenCodeReferenceSource = z.infer<typeof OpenCodeReferenceSourceSchema>;

export const OpenCodeReferenceInfoSchema = z.object({
  name: z.string(),
  path: z.string(),
  description: z.string().optional(),
  hidden: z.boolean().optional(),
  source: OpenCodeReferenceSourceSchema,
});
export type OpenCodeReferenceInfo = z.infer<typeof OpenCodeReferenceInfoSchema>;

export const OpenCodeFsEntrySchema = z.object({
  path: z.string(),
  type: z.enum(["file", "directory"]),
});
export type OpenCodeFsEntry = z.infer<typeof OpenCodeFsEntrySchema>;

export const OpenCodeFileReadResultSchema = z.object({
  path: z.string(),
  content: z.string(),
  encoding: z.enum(["utf8", "base64"]),
  sizeBytes: z.number().int().nonnegative(),
});
export type OpenCodeFileReadResult = z.infer<typeof OpenCodeFileReadResultSchema>;

export const OpenCodeFsWriteRequestSchema = z
  .object({
    workspace: z.string().trim().min(1).optional(),
    sessionId: z.string().trim().min(1).optional(),
    path: z.string().trim().min(1).max(4096),
    content: z.string(),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
  })
  .strict();
export type OpenCodeFsWriteRequest = z.infer<typeof OpenCodeFsWriteRequestSchema>;

export const OpenCodeFsWriteResultSchema = z.object({
  path: z.string(),
});
export type OpenCodeFsWriteResult = z.infer<typeof OpenCodeFsWriteResultSchema>;

export const OpenCodeMentionRangeSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().nonnegative(),
    text: z.string(),
  })
  .strict();
export type OpenCodeMentionRange = z.infer<typeof OpenCodeMentionRangeSchema>;

export const OpenCodeFileReferenceSchema = z
  .object({
    uri: z.string().min(1),
    source: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("inline") }).strict(),
        z.object({ type: z.literal("uri"), uri: z.string().min(1) }).strict(),
      ])
      .optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    mention: OpenCodeMentionRangeSchema.optional(),
  })
  .strict();
export type OpenCodeFileReference = z.infer<typeof OpenCodeFileReferenceSchema>;

export const OpenCodeAgentMentionSchema = z
  .object({
    name: z.string().min(1),
    mention: OpenCodeMentionRangeSchema.optional(),
  })
  .strict();
export type OpenCodeAgentMention = z.infer<typeof OpenCodeAgentMentionSchema>;

export const OpenCodeSkillMentionSchema = z
  .object({
    id: z.string().min(1),
    mention: OpenCodeMentionRangeSchema.optional(),
  })
  .strict();
export type OpenCodeSkillMention = z.infer<typeof OpenCodeSkillMentionSchema>;

export const SessionCommandRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    text: z.string().max(500_000).default(""),
    platform: ClientPlatformSchema.default("cli"),
    modelTier: ModelTierSchema.optional(),
    localModelId: z.string().min(1).optional(),
    cloudModelId: z.string().min(1).optional(),
    context: PromptContextSchema.optional(),
    attachments: z.array(ChatAttachmentSchema).max(10).optional(),
    files: z.array(OpenCodeFileReferenceSchema).max(50).optional(),
    agents: z.array(OpenCodeAgentMentionSchema).max(20).optional(),
    skills: z.array(OpenCodeSkillMentionSchema).max(20).optional(),
    delivery: z.enum(["steer", "queue"]).optional(),
  })
  .strict();
export type SessionCommandRequest = z.infer<typeof SessionCommandRequestSchema>;

export const SessionCommandResponseSchema = z.object({
  accepted: z.literal(true),
  messageId: z.string(),
  mode: z.literal("code"),
  command: z.string(),
});
export type SessionCommandResponse = z.infer<typeof SessionCommandResponseSchema>;

export const SessionSkillRequestSchema = z
  .object({
    id: z.string().trim().min(1).max(256),
    resume: z.boolean().default(false),
    platform: ClientPlatformSchema.default("cli"),
    modelTier: ModelTierSchema.optional(),
    localModelId: z.string().min(1).optional(),
    cloudModelId: z.string().min(1).optional(),
  })
  .strict();
export type SessionSkillRequest = z.infer<typeof SessionSkillRequestSchema>;

export const SessionSkillResponseSchema = z.object({
  activated: z.literal(true),
  skillId: z.string(),
  sessionId: z.string(),
  accepted: z.boolean().optional(),
  messageId: z.string().optional(),
  opencodeSessionId: z.string().optional(),
});
export type SessionSkillResponse = z.infer<typeof SessionSkillResponseSchema>;
