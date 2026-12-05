/**
 * Wire types are GENERATED from contracts/schemas/interaction.schema.json
 * (bun contracts/codegen/generate.ts). This file is a stable facade that
 * keeps the historical import paths and export names intact.
 */

export {
  InteractionModeSchema,
  ClientPlatformSchema,
  ModelTierSchema,
  MessageRoleSchema,
  EngineKindSchema,
  AnyJSONSchema,
  SessionSchema,
  MessageErrorSchema,
  MessageMetadataSchema,
  MessageSchema,
  PromptContextSchema,
  ChatAttachmentSchema,
  SendMessageRequestSchema,
  CreateSessionRequestSchema,
  SwitchModeRequestSchema,
  UpdateSessionRequestSchema,
  TruncateSessionRequestSchema,
  FormReplyRequestSchema,
  CancelFormRequestSchema,
} from "./generated/contracts.ts";

export type {
  InteractionMode,
  ClientPlatform,
  ModelTier,
  MessageRole,
  EngineKind,
  AnyJSON,
  Session,
  MessageError,
  MessageMetadata,
  Message,
  PromptContext,
  ChatAttachment,
  SendMessageRequest,
  CreateSessionRequest,
  SwitchModeRequest,
  UpdateSessionRequest,
  TruncateSessionRequest,
  FormReplyRequest,
  CancelFormRequest,
} from "./generated/contracts.ts";
