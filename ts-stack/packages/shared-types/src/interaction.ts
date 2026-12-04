import { z } from "zod";

export const InteractionModeSchema = z.enum(["chat", "code"]);
export type InteractionMode = z.infer<typeof InteractionModeSchema>;

export const ClientPlatformSchema = z.enum(["cli", "web", "macos", "ios"]);
export type ClientPlatform = z.infer<typeof ClientPlatformSchema>;

export const ModelTierSchema = z.enum(["local", "cloud-fast", "cloud-reasoning"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const MessageRoleSchema = z.enum(["system", "user", "assistant", "tool"]);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const EngineKindSchema = z.enum(["mastra", "opencode"]);
export type EngineKind = z.infer<typeof EngineKindSchema>;

export const SessionSchema = z.object({
  id: z.string().uuid(),
  mode: InteractionModeSchema,
  title: z.string(),
  workspacePath: z.string().nullable(),
  mastraThreadId: z.string().nullable(),
  opencodeSessionId: z.string().nullable(),
  modelTier: ModelTierSchema,
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type Session = z.infer<typeof SessionSchema>;

export const MessageSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  role: MessageRoleSchema,
  mode: InteractionModeSchema,
  platform: ClientPlatformSchema.optional(),
  content: z.string(),
  metadata: z.record(z.unknown()).default({}),
  createdAt: z.string().datetime(),
});
export type Message = z.infer<typeof MessageSchema>;

export const CreateSessionRequestSchema = z.object({
  mode: InteractionModeSchema.default("chat"),
  title: z.string().min(1).max(200).optional(),
  workspacePath: z.string().optional(),
  modelTier: ModelTierSchema.default("local"),
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const SwitchModeRequestSchema = z.object({
  mode: InteractionModeSchema,
  workspacePath: z.string().optional(),
  syncMemory: z.boolean().default(true),
});
export type SwitchModeRequest = z.infer<typeof SwitchModeRequestSchema>;

export const ChatAttachmentSchema = z.object({
  name: z.string().min(1).max(255),
  mime: z.string().min(1).max(255),
  /** Base64 payload (no data: prefix). */
  data: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

export const SendMessageRequestSchema = z.object({
  content: z.string().min(1),
  platform: ClientPlatformSchema.default("cli"),
  modelTier: ModelTierSchema.optional(),
  /** Explicit MLX model id when `modelTier` is `local` (e.g. the 26B vs E4B). */
  localModelId: z.string().min(1).optional(),
  /** Optional active UI/editor context (e.g. macOS AXUIElement or open file) */
  context: z
    .object({
      activeApp: z.string().optional(),
      selectedText: z.string().optional(),
      activeFilePath: z.string().optional(),
      cursorLine: z.number().int().positive().optional(),
    })
    .optional(),
  /** User-provided file/image attachments (base64). */
  attachments: z.array(ChatAttachmentSchema).max(10).optional(),
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;
