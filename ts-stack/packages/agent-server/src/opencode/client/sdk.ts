/**
 * Single OpenCode SDK boundary for agent-server production code.
 *
 * Every runtime interaction with `@opencode/client` goes through this module
 * so SDK imports, error helpers, and shared types stay confined to the
 * OpenCode client layer.
 */

export type {
  FileDiffInfo,
  FormInfo,
  ModelRef,
  OpenCodeClient,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";
export {
  ClientError,
  isCommandNotFoundError,
  isConflictError,
  isFileNotFoundError,
  isForbiddenError,
  isFormNotFoundError,
  isInvalidRequestError,
  isLocationNotFoundError,
  isServiceUnavailableError,
  isSessionNotFoundError,
  isSkillNotFoundError,
  isUnauthorizedError,
  OpenCode,
} from "@opencode/client";
export { Service } from "@opencode/client/service";
