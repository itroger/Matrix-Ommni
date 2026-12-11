/**
 * Wire types are GENERATED from contracts/schemas/server.schema.json
 * (bun contracts/codegen/generate.ts). This file is a stable facade that
 * re-exports the generated schema/state types under their canonical names.
 */

export {
  ActiveStreamToolSnapshotSchema,
  ActiveStreamSnapshotSchema,
  QueuedTurnSnapshotSchema,
  WorkspaceDirectoryEntrySchema,
  WorkspaceListResponseSchema,
  OmniHealthServiceFlagSchema,
  OmniHealthCloudFlagSchema,
  OmniHealthMlxModelSchema,
  OmniHealthMlxQueueSchema,
  OmniHealthServicesSchema,
  OmniHealthStatusSchema,
} from "./generated/contracts.ts";

export type {
  ActiveStreamToolSnapshot,
  ActiveStreamSnapshot,
  QueuedTurnSnapshot,
  WorkspaceDirectoryEntry,
  WorkspaceListResponse,
  OmniHealthServiceFlag,
  OmniHealthCloudFlag,
  OmniHealthMlxModel,
  OmniHealthMlxQueue,
  OmniHealthServices,
  OmniHealthStatus,
} from "./generated/contracts.ts";
