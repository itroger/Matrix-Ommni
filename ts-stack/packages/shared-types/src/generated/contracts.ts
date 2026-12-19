// AUTO-GENERATED FILE — DO NOT EDIT.
// Source of truth: contracts/schemas/*.json
// Regenerate with: bun contracts/codegen/generate.ts

import { z } from "zod";

export const ApprovalRiskLevelSchema = z.enum(["low", "medium", "high", "critical"]);
export type ApprovalRiskLevel = z.infer<typeof ApprovalRiskLevelSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "denied", "expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalDecisionSchema = z.enum(["approve_once", "approve_session", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalRequestSchema = z.object({
  "id": z.string().uuid(),
  "sessionId": z.string().uuid(),
  "engine": z.enum(["mastra", "opencode"]),
  "toolName": z.string(),
  "riskLevel": ApprovalRiskLevelSchema,
  "summary": z.string(),
  "payload": z.record(z.string(), z.unknown()),
  "status": ApprovalStatusSchema,
  "decidedByPlatform": z.enum(["cli", "web", "macos", "ios"]).nullable(),
  "reason": z.string().nullable(),
  "expiresAt": z.string().datetime().nullable(),
  "createdAt": z.string().datetime(),
  "decidedAt": z.string().datetime().nullable()
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ClientPlatformSchema = z.enum(["cli", "web", "macos", "ios"]);
export type ClientPlatform = z.infer<typeof ClientPlatformSchema>;

export const ApprovalDecisionRequestSchema = z.object({
  "decision": ApprovalDecisionSchema,
  "platform": ClientPlatformSchema,
  "reason": z.string().max(500).optional()
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;

export const PendingApprovalsResponseSchema = z.object({
  "approvals": z.array(ApprovalRequestSchema)
});
export type PendingApprovalsResponse = z.infer<typeof PendingApprovalsResponseSchema>;

export const ApprovalDecisionResponseSchema = z.object({
  "approval": ApprovalRequestSchema
});
export type ApprovalDecisionResponse = z.infer<typeof ApprovalDecisionResponseSchema>;

export const TurnModeSchema = z.enum(["chat", "code", "image"]);
export type TurnMode = z.infer<typeof TurnModeSchema>;

/** chat = Mastra assistant engine; code = OpenCode V2 coding engine */
export const InteractionModeSchema = z.enum(["chat", "code"]);
export type InteractionMode = z.infer<typeof InteractionModeSchema>;

/** Explicit model routing tier (local MLX or DeepSeek cloud). Defaults to local everywhere; cloud-fast is only used when explicitly selected. */
export const ModelTierSchema = z.enum(["local", "cloud-fast"]);
export type ModelTier = z.infer<typeof ModelTierSchema>;

export const MessageRoleSchema = z.enum(["system", "user", "assistant", "tool"]);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const EngineKindSchema = z.enum(["mastra", "opencode"]);
export type EngineKind = z.infer<typeof EngineKindSchema>;

/** Arbitrary JSON value (TS: unknown; Swift: JSONValue). */
export const AnyJSONSchema = z.unknown();
export type AnyJSON = z.infer<typeof AnyJSONSchema>;

export const SessionSchema = z.object({
  "id": z.string().uuid(),
  "mode": InteractionModeSchema,
  "title": z.string(),
  "workspacePath": z.string().nullable().optional(),
  "mastraThreadId": z.string().nullable().optional(),
  "opencodeSessionId": z.string().nullable().optional(),
  "modelTier": ModelTierSchema,
  "createdAt": z.string().datetime(),
  "updatedAt": z.string().datetime()
});
export type Session = z.infer<typeof SessionSchema>;

export const MessageErrorSchema = z.object({
  "type": z.string().optional(),
  "message": z.string().optional()
});
export type MessageError = z.infer<typeof MessageErrorSchema>;

export const CodeDiffPayloadSchema = z.object({
  "filePath": z.string(),
  "originalContent": z.string(),
  "modifiedContent": z.string(),
  "unifiedDiff": z.string(),
  "language": z.string().optional(),
  "additions": z.number().int().min(0).optional(),
  "deletions": z.number().int().min(0).optional(),
  "status": z.enum(["added", "deleted", "modified"]).optional(),
  "messageId": z.string().optional()
});
export type CodeDiffPayload = z.infer<typeof CodeDiffPayloadSchema>;

export const ToolPartStatusSchema = z.enum(["running", "success", "error"]);
export type ToolPartStatus = z.infer<typeof ToolPartStatusSchema>;

/** Ordered assistant output part, mirroring OpenCode's SessionMessageAssistant.content[]. Strict discriminated union in TS; tolerant flat struct in Swift (x-swift-flat). */
export const TranscriptPartSchema = z.discriminatedUnion("kind", [
  z.object({
  "kind": z.literal("text"),
  "partId": z.string(),
  "text": z.string()
}),
  z.object({
  "kind": z.literal("reasoning"),
  "partId": z.string(),
  "text": z.string()
}),
  z.object({
  "kind": z.literal("tool"),
  "partId": z.string(),
  "callId": z.string(),
  "toolName": z.string(),
  "args": z.record(z.string(), z.unknown()),
  "status": ToolPartStatusSchema,
  "result": AnyJSONSchema.optional(),
  "startedAt": z.string(),
  "completedAt": z.string().optional()
})
]);
export type TranscriptPart = z.infer<typeof TranscriptPartSchema>;

/** Open object: unknown extra keys are preserved (TS passthrough, Swift ignores extras). */
export const MessageMetadataSchema = z.object({
  "modelId": z.string().optional(),
  "diffs": z.array(CodeDiffPayloadSchema).optional(),
  "parts": z.array(TranscriptPartSchema).optional(),
  "finish": z.string().optional(),
  "interrupted": z.boolean().optional(),
  "error": MessageErrorSchema.optional()
}).passthrough();
export type MessageMetadata = z.infer<typeof MessageMetadataSchema>;

export const MessageSchema = z.object({
  "id": z.string().uuid(),
  "sessionId": z.string().uuid(),
  "role": MessageRoleSchema,
  "mode": InteractionModeSchema,
  "content": z.string(),
  "platform": ClientPlatformSchema.optional(),
  "metadata": MessageMetadataSchema.default({}),
  "createdAt": z.string().datetime()
});
export type Message = z.infer<typeof MessageSchema>;

export const PromptContextSchema = z.object({
  "activeApp": z.string().optional(),
  "selectedText": z.string().optional(),
  "activeFilePath": z.string().optional(),
  "cursorLine": z.number().int().min(1).optional()
});
export type PromptContext = z.infer<typeof PromptContextSchema>;

export const ChatAttachmentSchema = z.object({
  "name": z.string().min(1).max(255),
  "mime": z.string().min(1).max(255),
  "data": z.string().min(1),
  "size": z.number().int().min(0).optional()
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

export const SendMessageRequestSchema = z.object({
  "turnMode": TurnModeSchema.optional(),
  "content": z.string().min(1),
  "platform": ClientPlatformSchema.default("cli"),
  "modelTier": ModelTierSchema.optional(),
  "localModelId": z.string().min(1).optional(),
  "cloudModelId": z.string().min(1).optional(),
  "context": PromptContextSchema.optional(),
  "attachments": z.array(ChatAttachmentSchema).max(10).optional(),
  "clientRequestId": z.string().min(1).max(128).optional()
});
export type SendMessageRequest = z.infer<typeof SendMessageRequestSchema>;

export const CreateSessionRequestSchema = z.object({
  "mode": InteractionModeSchema.default("chat"),
  "title": z.string().min(1).max(200).optional(),
  "workspacePath": z.string().optional(),
  "modelTier": ModelTierSchema.default("local")
});
export type CreateSessionRequest = z.infer<typeof CreateSessionRequestSchema>;

export const SwitchModeRequestSchema = z.object({
  "mode": InteractionModeSchema,
  "workspacePath": z.string().optional(),
  "syncMemory": z.boolean().default(true)
});
export type SwitchModeRequest = z.infer<typeof SwitchModeRequestSchema>;

export const UpdateSessionRequestSchema = z.object({
  "title": z.string().trim().min(1).max(200).optional(),
  "workspacePath": z.string().trim().min(1).optional()
});
export type UpdateSessionRequest = z.infer<typeof UpdateSessionRequestSchema>;

export const TruncateSessionRequestSchema = z.object({
  "deleteCount": z.number().int().min(0).max(10000).optional(),
  "restoreFiles": z.boolean().optional()
});
export type TruncateSessionRequest = z.infer<typeof TruncateSessionRequestSchema>;

export const FormReplyRequestSchema = z.object({
  "answer": z.record(z.string(), z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string())
]))
});
export type FormReplyRequest = z.infer<typeof FormReplyRequestSchema>;

export const CancelFormRequestSchema = z.object({
  "message": z.string().max(2000).optional()
});
export type CancelFormRequest = z.infer<typeof CancelFormRequestSchema>;

export const OpenCodeFsWriteRequestSchema = z.object({
  "workspace": z.string().trim().min(1).optional(),
  "sessionId": z.string().trim().min(1).optional(),
  "path": z.string().trim().min(1).max(4096),
  "content": z.string(),
  "encoding": z.enum(["utf8", "base64"]).default("utf8")
}).strict();
export type OpenCodeFsWriteRequest = z.infer<typeof OpenCodeFsWriteRequestSchema>;

export const RemoteRevertResultSchema = z.object({
  "reverted": z.boolean(),
  "error": z.string().optional()
});
export type RemoteRevertResult = z.infer<typeof RemoteRevertResultSchema>;

export const SessionsResponseSchema = z.object({
  "sessions": z.array(SessionSchema)
});
export type SessionsResponse = z.infer<typeof SessionsResponseSchema>;

export const SessionResponseSchema = z.object({
  "session": SessionSchema
});
export type SessionResponse = z.infer<typeof SessionResponseSchema>;

export const ActiveStreamToolSnapshotSchema = z.object({
  "callId": z.string(),
  "engine": EngineKindSchema,
  "toolName": z.string(),
  "args": z.record(z.string(), z.unknown()),
  "status": ToolPartStatusSchema,
  "result": z.unknown().optional(),
  "startedAt": z.string(),
  "completedAt": z.string().optional()
});
export type ActiveStreamToolSnapshot = z.infer<typeof ActiveStreamToolSnapshotSchema>;

/** Current server-side phase of an in-flight assistant turn, surfaced so clients never mistake a finished tool step for active work. */
export const RunPhaseSchema = z.enum(["thinking", "answering", "tool_running"]);
export type RunPhase = z.infer<typeof RunPhaseSchema>;

export const ActiveStreamSnapshotSchema = z.object({
  "sessionId": z.string(),
  "messageId": z.string(),
  "mode": InteractionModeSchema.optional(),
  "engine": EngineKindSchema,
  "modelId": z.string().optional(),
  "content": z.string(),
  "reasoning": z.string(),
  "tools": z.array(ActiveStreamToolSnapshotSchema),
  "parts": z.array(TranscriptPartSchema),
  "diffs": z.array(CodeDiffPayloadSchema),
  "phase": RunPhaseSchema.optional(),
  "phaseStartedAt": z.string().optional(),
  "activeToolCallId": z.string().optional(),
  "activeToolName": z.string().optional(),
  "startedAt": z.string(),
  "updatedAt": z.string()
});
export type ActiveStreamSnapshot = z.infer<typeof ActiveStreamSnapshotSchema>;

/** A turn accepted via HTTP 202 but still queued behind the session's active turn. Its user message is not persisted yet, so session snapshots surface these for client-side restore (refresh / SSE reconnect). */
export const QueuedTurnSnapshotSchema = z.object({
  "messageId": z.string(),
  "content": z.string(),
  "platform": ClientPlatformSchema,
  "enqueuedAt": z.string().datetime()
});
export type QueuedTurnSnapshot = z.infer<typeof QueuedTurnSnapshotSchema>;

export const SessionDetailResponseSchema = z.object({
  "session": SessionSchema,
  "messages": z.array(MessageSchema),
  "activeStream": z.union([
  ActiveStreamSnapshotSchema,
  z.null()
]).optional(),
  "queuedTurns": z.array(QueuedTurnSnapshotSchema).optional()
});
export type SessionDetailResponse = z.infer<typeof SessionDetailResponseSchema>;

export const SendMessageResponseSchema = z.object({
  "accepted": z.boolean(),
  "messageId": z.string(),
  "mode": InteractionModeSchema.optional(),
  "deduplicated": z.boolean().optional()
});
export type SendMessageResponse = z.infer<typeof SendMessageResponseSchema>;

export const DeleteSessionResponseSchema = z.object({
  "deleted": z.boolean(),
  "sessionId": z.string()
});
export type DeleteSessionResponse = z.infer<typeof DeleteSessionResponseSchema>;

export const AbortRequestSchema = z.object({
  "messageId": z.string().min(1).optional()
});
export type AbortRequest = z.infer<typeof AbortRequestSchema>;

export const AbortSessionResponseSchema = z.object({
  "aborted": z.boolean()
});
export type AbortSessionResponse = z.infer<typeof AbortSessionResponseSchema>;

export const TruncateSessionResponseSchema = z.object({
  "deletedCount": z.number().int().min(0),
  "remainingCount": z.number().int().min(0),
  "remoteRevert": RemoteRevertResultSchema.optional()
});
export type TruncateSessionResponse = z.infer<typeof TruncateSessionResponseSchema>;

export const FormOptionSchema = z.object({
  "value": z.string(),
  "label": z.string(),
  "description": z.string().optional()
});
export type FormOption = z.infer<typeof FormOptionSchema>;

/** Open question-form field; unknown extra keys are preserved (TS passthrough). */
export const FormFieldSchema = z.object({
  "key": z.string(),
  "type": z.string(),
  "title": z.string().optional(),
  "description": z.string().optional(),
  "required": z.boolean().optional(),
  "hidden": z.boolean().optional(),
  "placeholder": z.string().optional(),
  "default": AnyJSONSchema.optional(),
  "url": z.string().optional(),
  "options": z.array(FormOptionSchema).optional()
}).passthrough();
export type FormField = z.infer<typeof FormFieldSchema>;

export const FormRequestSchema = z.object({
  "id": z.string(),
  "sessionId": z.string(),
  "title": z.string(),
  "fields": z.array(FormFieldSchema)
});
export type FormRequest = z.infer<typeof FormRequestSchema>;

export const FormsResponseSchema = z.object({
  "forms": z.array(FormRequestSchema)
});
export type FormsResponse = z.infer<typeof FormsResponseSchema>;

export const RagDocTypeSchema = z.enum(["markdown", "text", "json", "html"]);
export type RagDocType = z.infer<typeof RagDocTypeSchema>;

export const RagQueryModeSchema = z.enum(["hybrid", "graph"]);
export type RagQueryMode = z.infer<typeof RagQueryModeSchema>;

/** LLM-based metadata extraction options passed to @mastra/rag MDocument.chunk({ extract }). */
export const RagExtractConfigSchema = z.object({
  "title": z.boolean().optional(),
  "summary": z.boolean().optional(),
  "keywords": z.boolean().optional(),
  "questions": z.boolean().optional(),
  "keywordsCount": z.number().int().min(1).max(15).optional(),
  "questionsCount": z.number().int().min(1).max(10).optional(),
  "modelTier": ModelTierSchema.optional()
});
export type RagExtractConfig = z.infer<typeof RagExtractConfigSchema>;

/** Relative weights for @mastra/rag rerank() scoring (semantic LLM, vector similarity, original rank position). */
export const RagRerankWeightsSchema = z.object({
  "semantic": z.number().min(0).max(1).optional(),
  "vector": z.number().min(0).max(1).optional(),
  "position": z.number().min(0).max(1).optional()
});
export type RagRerankWeights = z.infer<typeof RagRerankWeightsSchema>;

export const UpsertWorkingMemoryRequestSchema = z.object({
  "content": z.string().trim().min(1).max(50000)
});
export type UpsertWorkingMemoryRequest = z.infer<typeof UpsertWorkingMemoryRequestSchema>;

/** Cross-field rules (path-or-content, overlap < chunkSize) are enforced by the handwritten TS wrapper on top of this generated base. */
export const RagIngestRequestSchema = z.object({
  "path": z.string().trim().min(1).max(4096).optional(),
  "recursive": z.boolean().optional(),
  "maxFiles": z.number().int().min(1).max(300).optional(),
  "title": z.string().trim().max(255).optional(),
  "content": z.string().min(1).max(2000000).optional(),
  "source": z.string().trim().min(1).max(4096).optional(),
  "docType": RagDocTypeSchema.optional(),
  "chunkSize": z.number().int().min(100).max(4000).optional(),
  "overlap": z.number().int().min(0).max(1000).optional(),
  "metadata": z.record(z.string(), z.unknown()).optional(),
  "extract": RagExtractConfigSchema.optional(),
  "force": z.boolean().optional()
});
export type RagIngestRequest = z.infer<typeof RagIngestRequestSchema>;

export const RagQueryRequestSchema = z.object({
  "query": z.string().trim().min(1).max(4000),
  "topK": z.number().int().min(1).max(30).optional(),
  "minSimilarity": z.number().min(0).max(1).optional(),
  "sourcePrefix": z.string().trim().min(1).max(1024).optional(),
  "mode": RagQueryModeSchema.optional(),
  "rerank": z.boolean().optional(),
  "rerankWeights": RagRerankWeightsSchema.optional(),
  "randomWalkSteps": z.number().int().min(10).max(500).optional(),
  "restartProb": z.number().min(0.01).max(0.99).optional(),
  "graphThreshold": z.number().min(0).max(1).optional(),
  "modelTier": ModelTierSchema.optional()
});
export type RagQueryRequest = z.infer<typeof RagQueryRequestSchema>;

export const NetworkRunRequestSchema = z.object({
  "task": z.string().trim().min(1).max(10000),
  "modelTier": ModelTierSchema.optional()
});
export type NetworkRunRequest = z.infer<typeof NetworkRunRequestSchema>;

export const EvalMetricNameSchema = z.enum(["relevancy", "faithfulness", "hallucination", "bias", "toxicity", "toneConsistency", "summarization", "completeness"]);
export type EvalMetricName = z.infer<typeof EvalMetricNameSchema>;

export const EvalsRunRequestSchema = z.object({
  "input": z.string().trim().min(1).max(20000),
  "output": z.string().trim().min(1).max(20000),
  "context": z.string().max(100000).optional(),
  "sourceText": z.string().max(100000).optional(),
  "referenceTone": z.string().max(2000).optional(),
  "modelId": z.string().trim().min(1).max(200).optional(),
  "metrics": z.array(EvalMetricNameSchema).optional()
});
export type EvalsRunRequest = z.infer<typeof EvalsRunRequestSchema>;

export const EvalDatasetItemSchema = z.object({
  "id": z.string().min(1).max(120).optional(),
  "input": z.string().trim().min(1).max(20000),
  "output": z.string().trim().min(1).max(20000),
  "context": z.string().max(100000).optional(),
  "sourceText": z.string().max(100000).optional(),
  "referenceTone": z.string().max(2000).optional(),
  "groundTruth": z.string().max(20000).optional(),
  "modelId": z.string().trim().min(1).max(200).optional()
});
export type EvalDatasetItem = z.infer<typeof EvalDatasetItemSchema>;

export const EvalsBatchRequestSchema = z.object({
  "datasetName": z.string().trim().min(1).max(200).optional(),
  "items": z.array(EvalDatasetItemSchema).min(1).max(200),
  "metrics": z.array(EvalMetricNameSchema).optional(),
  "concurrency": z.number().int().min(1).max(10).optional(),
  "thresholds": z.record(z.string(), z.number().min(0).max(1)).optional(),
  "persist": z.boolean().optional()
});
export type EvalsBatchRequest = z.infer<typeof EvalsBatchRequestSchema>;

export const MemorySearchContextMessageSchema = z.object({
  "id": z.string(),
  "role": z.string(),
  "content": z.string(),
  "createdAt": z.string()
});
export type MemorySearchContextMessage = z.infer<typeof MemorySearchContextMessageSchema>;

export const MemorySearchContextSchema = z.object({
  "before": z.array(MemorySearchContextMessageSchema).optional(),
  "after": z.array(MemorySearchContextMessageSchema).optional()
});
export type MemorySearchContext = z.infer<typeof MemorySearchContextSchema>;

export const MemorySearchHitSchema = z.object({
  "id": z.string(),
  "role": z.string(),
  "content": z.string(),
  "createdAt": z.string(),
  "threadId": z.string().optional(),
  "threadTitle": z.string().optional(),
  "context": MemorySearchContextSchema.optional()
});
export type MemorySearchHit = z.infer<typeof MemorySearchHitSchema>;

export const WorkflowSummarySchema = z.object({
  "id": z.string(),
  "name": z.string(),
  "description": z.string(),
  "supportsSuspendResume": z.boolean(),
  "controlFlow": z.array(z.string()).optional(),
  "tags": z.array(z.string()).optional()
});
export type WorkflowSummary = z.infer<typeof WorkflowSummarySchema>;

export const WorkflowSuspendPayloadSchema = z.object({
  "message": z.string().optional(),
  "suggestedTitle": z.string().optional(),
  "briefingPreview": z.string().optional()
});
export type WorkflowSuspendPayload = z.infer<typeof WorkflowSuspendPayloadSchema>;

export const WorkflowRunOutputSchema = z.object({
  "savedToNotes": z.boolean().optional(),
  "savedToMemory": z.boolean().optional(),
  "title": z.string().optional(),
  "briefingMarkdown": z.string().optional(),
  "reportMarkdown": z.string().optional(),
  "workspacePath": z.string().optional(),
  "auditMode": z.string().optional(),
  "iterations": z.number().int().optional(),
  "approved": z.boolean().optional(),
  "topic": z.string().optional(),
  "findingsCount": z.number().int().optional()
});
export type WorkflowRunOutput = z.infer<typeof WorkflowRunOutputSchema>;

export const WorkflowStreamEventEnvelopeSchema = z.object({
  "runId": z.string(),
  "workflowId": z.string(),
  "type": z.string(),
  "stepId": z.string().optional(),
  "status": z.string().optional(),
  "timestamp": z.string(),
  "payload": z.unknown().optional()
});
export type WorkflowStreamEventEnvelope = z.infer<typeof WorkflowStreamEventEnvelopeSchema>;

export const WorkflowRunResultSchema = z.object({
  "runId": z.string(),
  "workflowId": z.string(),
  "status": z.string(),
  "suspendedSteps": z.array(z.array(z.string())).optional(),
  "suspendPayload": WorkflowSuspendPayloadSchema.optional(),
  "result": WorkflowRunOutputSchema.optional(),
  "error": z.string().optional()
});
export type WorkflowRunResult = z.infer<typeof WorkflowRunResultSchema>;

export const RagStatsSchema = z.object({
  "documentCount": z.number().int().default(0),
  "chunkCount": z.number().int().default(0)
});
export type RagStats = z.infer<typeof RagStatsSchema>;

export const RagDocumentSummarySchema = z.object({
  "id": z.string(),
  "source": z.string(),
  "title": z.string(),
  "docType": z.string(),
  "contentHash": z.string(),
  "chunkCount": z.number().int(),
  "metadata": z.record(z.string(), z.unknown()),
  "createdAt": z.string(),
  "updatedAt": z.string()
});
export type RagDocumentSummary = z.infer<typeof RagDocumentSummarySchema>;

export const RagSearchHitSchema = z.object({
  "chunkId": z.string(),
  "documentId": z.string(),
  "source": z.string(),
  "title": z.string(),
  "docType": z.string(),
  "chunkIndex": z.number().int(),
  "content": z.string(),
  "similarity": z.number(),
  "metadata": z.record(z.string(), z.unknown())
});
export type RagSearchHit = z.infer<typeof RagSearchHitSchema>;

export const RagIngestFileStatusSchema = z.enum(["indexed", "skipped", "failed"]);
export type RagIngestFileStatus = z.infer<typeof RagIngestFileStatusSchema>;

export const RagIngestFileEntrySchema = z.object({
  "source": z.string(),
  "title": z.string(),
  "status": RagIngestFileStatusSchema,
  "chunkCount": z.number().int().min(0).optional(),
  "error": z.string().optional()
});
export type RagIngestFileEntry = z.infer<typeof RagIngestFileEntrySchema>;

export const RagIngestPathResultSchema = z.object({
  "targetPath": z.string(),
  "indexedCount": z.number().int(),
  "skippedCount": z.number().int(),
  "failedCount": z.number().int(),
  "totalChunks": z.number().int(),
  "files": z.array(RagIngestFileEntrySchema)
});
export type RagIngestPathResult = z.infer<typeof RagIngestPathResultSchema>;

export const RagIngestTextResultSchema = z.object({
  "document": RagDocumentSummarySchema,
  "skipped": z.boolean(),
  "chunkCount": z.number().int()
});
export type RagIngestTextResult = z.infer<typeof RagIngestTextResultSchema>;

export const SpecialistAgentInfoSchema = z.object({
  "id": z.string(),
  "name": z.string(),
  "role": z.string(),
  "capabilities": z.array(z.string())
});
export type SpecialistAgentInfo = z.infer<typeof SpecialistAgentInfoSchema>;

export const EvalScoresSchema = z.object({
  "relevancy": z.number(),
  "completeness": z.number(),
  "safety": z.number(),
  "faithfulness": z.number().optional(),
  "hallucination": z.number().optional(),
  "bias": z.number().optional(),
  "toxicity": z.number().optional(),
  "toneConsistency": z.number().optional(),
  "summarization": z.number().optional(),
  "overall": z.number()
});
export type EvalScores = z.infer<typeof EvalScoresSchema>;

export const EvalRunRecordSchema = z.object({
  "id": z.string(),
  "source": z.string(),
  "sessionId": z.string().optional(),
  "modelId": z.string().optional(),
  "inputPreview": z.string(),
  "outputPreview": z.string(),
  "scores": EvalScoresSchema,
  "createdAt": z.string()
});
export type EvalRunRecord = z.infer<typeof EvalRunRecordSchema>;

export const EvalAveragesSchema = z.object({
  "relevancy": z.number(),
  "completeness": z.number(),
  "safety": z.number(),
  "faithfulness": z.number().optional(),
  "hallucination": z.number().optional(),
  "bias": z.number().optional(),
  "toxicity": z.number().optional(),
  "toneConsistency": z.number().optional(),
  "summarization": z.number().optional(),
  "overall": z.number()
});
export type EvalAverages = z.infer<typeof EvalAveragesSchema>;

export const EvalSummarySchema = z.object({
  "totalRuns": z.number().int(),
  "averages": EvalAveragesSchema,
  "recent": z.array(EvalRunRecordSchema)
});
export type EvalSummary = z.infer<typeof EvalSummarySchema>;

export const EvalMetricInfoSchema = z.object({
  "id": EvalMetricNameSchema,
  "name": z.string(),
  "kind": z.enum(["llm", "code"]),
  "polarity": z.enum(["higher-is-better", "lower-is-better"]),
  "description": z.string()
});
export type EvalMetricInfo = z.infer<typeof EvalMetricInfoSchema>;

export const EvalBatchThresholdResultSchema = z.object({
  "metric": z.string(),
  "averageScore": z.number(),
  "threshold": z.number(),
  "polarity": z.enum(["higher-is-better", "lower-is-better"]),
  "passed": z.boolean()
});
export type EvalBatchThresholdResult = z.infer<typeof EvalBatchThresholdResultSchema>;

export const EvalBatchItemResultSchema = z.object({
  "itemId": z.string(),
  "index": z.number().int().min(0),
  "status": z.enum(["completed", "failed"]),
  "evaluation": EvalRunRecordSchema.optional(),
  "error": z.string().optional()
});
export type EvalBatchItemResult = z.infer<typeof EvalBatchItemResultSchema>;

export const EvalBatchResultSchema = z.object({
  "runId": z.string(),
  "datasetName": z.string(),
  "totalItems": z.number().int().min(0),
  "completedItems": z.number().int().min(0),
  "failedItems": z.number().int().min(0),
  "durationMs": z.number().int().min(0),
  "verdict": z.enum(["passed", "failed", "scored"]),
  "averages": EvalAveragesSchema,
  "thresholdResults": z.array(EvalBatchThresholdResultSchema).optional(),
  "items": z.array(EvalBatchItemResultSchema)
});
export type EvalBatchResult = z.infer<typeof EvalBatchResultSchema>;

export const NetworkInteractionEntrySchema = z.object({
  "input": z.string(),
  "output": z.string(),
  "timestamp": z.string()
});
export type NetworkInteractionEntry = z.infer<typeof NetworkInteractionEntrySchema>;

export const AgentNetworkRunResultSchema = z.object({
  "networkName": z.string(),
  "traceId": z.string(),
  "modelId": z.string(),
  "durationMs": z.number().int(),
  "finalAnswer": z.string(),
  "delegatedAgents": z.array(z.string()),
  "interactionHistory": z.record(z.string(), z.array(NetworkInteractionEntrySchema)),
  "interactionSummary": z.string(),
  "evaluation": EvalRunRecordSchema
});
export type AgentNetworkRunResult = z.infer<typeof AgentNetworkRunResultSchema>;

export const TelemetrySpanRecordSchema = z.object({
  "traceId": z.string(),
  "spanId": z.string(),
  "parentSpanId": z.string().nullable().optional(),
  "name": z.string(),
  "spanType": z.string(),
  "status": z.string(),
  "startedAt": z.string(),
  "endedAt": z.string(),
  "durationMs": z.number(),
  "entityType": z.string().nullable().optional(),
  "entityId": z.string().nullable().optional(),
  "entityName": z.string().nullable().optional(),
  "threadId": z.string().nullable().optional(),
  "runId": z.string().nullable().optional(),
  "sessionId": z.string().nullable().optional(),
  "serviceName": z.string().nullable().optional(),
  "model": z.string().nullable().optional(),
  "provider": z.string().nullable().optional(),
  "inputPreview": z.string().nullable().optional(),
  "outputPreview": z.string().nullable().optional(),
  "errorPreview": z.string().nullable().optional(),
  "timeToFirstTokenMs": z.number().nullable().optional()
});
export type TelemetrySpanRecord = z.infer<typeof TelemetrySpanRecordSchema>;

export const TelemetryOperationStatsSchema = z.object({
  "count": z.number().int().min(0),
  "avgDurationMs": z.number().int().min(0),
  "errorCount": z.number().int().min(0)
});
export type TelemetryOperationStats = z.infer<typeof TelemetryOperationStatsSchema>;

export const TelemetrySummarySchema = z.object({
  "serviceName": z.string(),
  "otelEnabled": z.boolean(),
  "otlpEndpoint": z.string().nullable(),
  "totalSpans": z.number().int(),
  "errorCount": z.number().int(),
  "avgDurationMs": z.number().int(),
  "byOperation": z.record(z.string(), TelemetryOperationStatsSchema)
});
export type TelemetrySummary = z.infer<typeof TelemetrySummarySchema>;

export const VoiceSpeakerSchema = z.object({
  "voiceId": z.string(),
  "name": z.string().optional(),
  "language": z.string().optional(),
  "provider": z.string().optional()
});
export type VoiceSpeaker = z.infer<typeof VoiceSpeakerSchema>;

export const VoiceProviderInfoSchema = z.object({
  "enabled": z.boolean(),
  "provider": z.string(),
  "model": z.string().optional(),
  "endpoint": z.string().nullable().optional()
});
export type VoiceProviderInfo = z.infer<typeof VoiceProviderInfoSchema>;

export const VoiceRealtimeInfoSchema = z.object({
  "enabled": z.boolean(),
  "mode": z.enum(["upstream-ws", "cascaded"]),
  "provider": z.string(),
  "model": z.string().optional(),
  "wsPath": z.string()
});
export type VoiceRealtimeInfo = z.infer<typeof VoiceRealtimeInfoSchema>;

export const VoiceStatusSchema = z.object({
  "stt": VoiceProviderInfoSchema,
  "tts": VoiceProviderInfoSchema,
  "realtime": VoiceRealtimeInfoSchema,
  "defaultSpeaker": z.string(),
  "speakers": z.array(VoiceSpeakerSchema)
});
export type VoiceStatus = z.infer<typeof VoiceStatusSchema>;

export const VoiceTtsRequestSchema = z.object({
  "text": z.string().trim().min(1).max(12000),
  "speaker": z.string().trim().min(1).max(120).optional(),
  "format": z.enum(["mp3", "wav", "opus", "pcm"]).optional(),
  "speed": z.number().min(0.25).max(4).optional()
});
export type VoiceTtsRequest = z.infer<typeof VoiceTtsRequestSchema>;

export const VoiceSttResultSchema = z.object({
  "text": z.string(),
  "language": z.string().optional(),
  "provider": z.string(),
  "model": z.string(),
  "durationMs": z.number().int().min(0)
});
export type VoiceSttResult = z.infer<typeof VoiceSttResultSchema>;

export const RagIngestPathRequestSchema = z.object({
  "path": z.string().trim().min(1).max(4096),
  "recursive": z.boolean().optional(),
  "maxFiles": z.number().int().min(1).max(300).optional(),
  "extract": RagExtractConfigSchema.optional(),
  "force": z.boolean().optional()
}).strict();
export type RagIngestPathRequest = z.infer<typeof RagIngestPathRequestSchema>;

export const RagIngestTextRequestSchema = z.object({
  "title": z.string().trim().max(255),
  "content": z.string().min(1).max(2000000),
  "source": z.string().trim().min(1).max(4096).optional(),
  "docType": RagDocTypeSchema.optional(),
  "extract": RagExtractConfigSchema.optional(),
  "force": z.boolean().optional()
}).strict();
export type RagIngestTextRequest = z.infer<typeof RagIngestTextRequestSchema>;

export const RagDocumentsResponseSchema = z.object({
  "stats": RagStatsSchema,
  "documents": z.array(RagDocumentSummarySchema)
});
export type RagDocumentsResponse = z.infer<typeof RagDocumentsResponseSchema>;

export const RagQueryResponseSchema = z.object({
  "query": z.string(),
  "mode": RagQueryModeSchema.optional(),
  "reranked": z.boolean().optional(),
  "count": z.number().int().min(0),
  "results": z.array(RagSearchHitSchema)
});
export type RagQueryResponse = z.infer<typeof RagQueryResponseSchema>;

export const DeleteRagDocumentResponseSchema = z.object({
  "deleted": z.boolean(),
  "id": z.string()
});
export type DeleteRagDocumentResponse = z.infer<typeof DeleteRagDocumentResponseSchema>;

export const NetworkAgentsResponseSchema = z.object({
  "networkName": z.string(),
  "agents": z.array(SpecialistAgentInfoSchema)
});
export type NetworkAgentsResponse = z.infer<typeof NetworkAgentsResponseSchema>;

export const VoiceTranscribeOptionsSchema = z.object({
  "filename": z.string().optional(),
  "mimeType": z.string().optional(),
  "language": z.string().optional(),
  "prompt": z.string().optional()
});
export type VoiceTranscribeOptions = z.infer<typeof VoiceTranscribeOptionsSchema>;

export const VoiceRealtimeParamsSchema = z.object({
  "sessionId": z.string().optional(),
  "speaker": z.string().optional(),
  "language": z.string().optional(),
  "modelTier": ModelTierSchema.optional(),
  "sampleRate": z.number().int().min(1).optional()
});
export type VoiceRealtimeParams = z.infer<typeof VoiceRealtimeParamsSchema>;

export const OpenCodeCommandInfoSchema = z.object({
  "name": z.string(),
  "description": z.string().optional()
});
export type OpenCodeCommandInfo = z.infer<typeof OpenCodeCommandInfoSchema>;

export const OpenCodeSkillInfoSchema = z.object({
  "id": z.string(),
  "name": z.string(),
  "description": z.string().optional(),
  "autoinvoke": z.boolean().optional(),
  "path": z.string(),
  "content": z.string()
});
export type OpenCodeSkillInfo = z.infer<typeof OpenCodeSkillInfoSchema>;

export const OpenCodeMentionRangeSchema = z.object({
  "start": z.number().int().min(0),
  "end": z.number().int().min(0),
  "text": z.string()
}).strict();
export type OpenCodeMentionRange = z.infer<typeof OpenCodeMentionRangeSchema>;

/** Discriminated source descriptor for an OpenCode reference. Swift keeps a handwritten enum for source compatibility. */
export const OpenCodeReferenceSourceSchema = z.discriminatedUnion("type", [
  z.object({
  "type": z.literal("local"),
  "path": z.string()
}).strict(),
  z.object({
  "type": z.literal("git"),
  "repository": z.string(),
  "branch": z.string().optional()
}).strict()
]);
export type OpenCodeReferenceSource = z.infer<typeof OpenCodeReferenceSourceSchema>;

export const OpenCodeReferenceInfoSchema = z.object({
  "name": z.string(),
  "path": z.string(),
  "description": z.string().optional(),
  "hidden": z.boolean().optional(),
  "source": OpenCodeReferenceSourceSchema
});
export type OpenCodeReferenceInfo = z.infer<typeof OpenCodeReferenceInfoSchema>;

export const OpenCodeFsEntrySchema = z.object({
  "path": z.string(),
  "type": z.enum(["file", "directory"])
});
export type OpenCodeFsEntry = z.infer<typeof OpenCodeFsEntrySchema>;

export const OpenCodeFileReadResultSchema = z.object({
  "path": z.string(),
  "content": z.string(),
  "encoding": z.enum(["utf8", "base64"]),
  "sizeBytes": z.number().int().min(0)
});
export type OpenCodeFileReadResult = z.infer<typeof OpenCodeFileReadResultSchema>;

export const OpenCodeFsWriteResultSchema = z.object({
  "path": z.string()
});
export type OpenCodeFsWriteResult = z.infer<typeof OpenCodeFsWriteResultSchema>;

/** Inline payload vs external URI source for an OpenCode file reference. */
export const OpenCodeFileReferenceSourceSchema = z.discriminatedUnion("type", [
  z.object({
  "type": z.literal("inline")
}).strict(),
  z.object({
  "type": z.literal("uri"),
  "uri": z.string().min(1)
}).strict()
]);
export type OpenCodeFileReferenceSource = z.infer<typeof OpenCodeFileReferenceSourceSchema>;

export const OpenCodeFileReferenceSchema = z.object({
  "uri": z.string().min(1),
  "source": OpenCodeFileReferenceSourceSchema.optional(),
  "name": z.string().optional(),
  "description": z.string().optional(),
  "mention": OpenCodeMentionRangeSchema.optional()
}).strict();
export type OpenCodeFileReference = z.infer<typeof OpenCodeFileReferenceSchema>;

export const OpenCodeAgentMentionSchema = z.object({
  "name": z.string().min(1),
  "mention": OpenCodeMentionRangeSchema.optional()
}).strict();
export type OpenCodeAgentMention = z.infer<typeof OpenCodeAgentMentionSchema>;

export const OpenCodeSkillMentionSchema = z.object({
  "id": z.string().min(1),
  "mention": OpenCodeMentionRangeSchema.optional()
}).strict();
export type OpenCodeSkillMention = z.infer<typeof OpenCodeSkillMentionSchema>;

export const SessionCommandRequestSchema = z.object({
  "name": z.string().trim().min(1).max(200),
  "text": z.string().max(500000).default(""),
  "platform": ClientPlatformSchema.default("cli"),
  "modelTier": ModelTierSchema.optional(),
  "localModelId": z.string().min(1).optional(),
  "cloudModelId": z.string().min(1).optional(),
  "context": PromptContextSchema.optional(),
  "attachments": z.array(ChatAttachmentSchema).max(10).optional(),
  "files": z.array(OpenCodeFileReferenceSchema).max(50).optional(),
  "agents": z.array(OpenCodeAgentMentionSchema).max(20).optional(),
  "skills": z.array(OpenCodeSkillMentionSchema).max(20).optional(),
  "delivery": z.enum(["steer", "queue"]).optional()
}).strict();
export type SessionCommandRequest = z.infer<typeof SessionCommandRequestSchema>;

export const SessionCommandResponseSchema = z.object({
  "accepted": z.boolean(),
  "messageId": z.string(),
  "mode": InteractionModeSchema,
  "command": z.string()
});
export type SessionCommandResponse = z.infer<typeof SessionCommandResponseSchema>;

export const SessionSkillRequestSchema = z.object({
  "id": z.string().trim().min(1).max(256),
  "resume": z.boolean().default(false),
  "platform": ClientPlatformSchema.default("cli"),
  "modelTier": ModelTierSchema.optional(),
  "localModelId": z.string().min(1).optional(),
  "cloudModelId": z.string().min(1).optional()
}).strict();
export type SessionSkillRequest = z.infer<typeof SessionSkillRequestSchema>;

export const SessionSkillResponseSchema = z.object({
  "activated": z.boolean(),
  "skillId": z.string(),
  "sessionId": z.string(),
  "accepted": z.boolean().optional(),
  "messageId": z.string().optional(),
  "opencodeSessionId": z.string().optional()
});
export type SessionSkillResponse = z.infer<typeof SessionSkillResponseSchema>;

export const OpenCodeMCPServerSchema = z.object({
  "name": z.string(),
  "title": z.string().optional(),
  "status": z.string()
});
export type OpenCodeMCPServer = z.infer<typeof OpenCodeMCPServerSchema>;

export const OpenCodeMCPServersResponseSchema = z.object({
  "servers": z.array(OpenCodeMCPServerSchema)
});
export type OpenCodeMCPServersResponse = z.infer<typeof OpenCodeMCPServersResponseSchema>;

export const OpenCodeCommandsResponseSchema = z.object({
  "commands": z.array(OpenCodeCommandInfoSchema)
});
export type OpenCodeCommandsResponse = z.infer<typeof OpenCodeCommandsResponseSchema>;

export const OpenCodeSkillsResponseSchema = z.object({
  "skills": z.array(OpenCodeSkillInfoSchema)
});
export type OpenCodeSkillsResponse = z.infer<typeof OpenCodeSkillsResponseSchema>;

export const OpenCodeReferencesResponseSchema = z.object({
  "references": z.array(OpenCodeReferenceInfoSchema)
});
export type OpenCodeReferencesResponse = z.infer<typeof OpenCodeReferencesResponseSchema>;

export const OpenCodeFsEntriesResponseSchema = z.object({
  "entries": z.array(OpenCodeFsEntrySchema)
});
export type OpenCodeFsEntriesResponse = z.infer<typeof OpenCodeFsEntriesResponseSchema>;

export const PushDeviceTokenRequestSchema = z.object({
  "platform": ClientPlatformSchema,
  "deviceToken": z.string().min(32).max(200),
  "liveActivityToken": z.string().min(32).max(200).nullable().optional()
});
export type PushDeviceTokenRequest = z.infer<typeof PushDeviceTokenRequestSchema>;

export const WorkspaceDirectoryEntrySchema = z.object({
  "name": z.string(),
  "path": z.string(),
  "isGitRepo": z.boolean()
});
export type WorkspaceDirectoryEntry = z.infer<typeof WorkspaceDirectoryEntrySchema>;

export const WorkspaceListResponseSchema = z.object({
  "defaultWorkspace": z.string(),
  "currentDir": z.string(),
  "parentDir": z.string().nullable(),
  "entries": z.array(WorkspaceDirectoryEntrySchema)
});
export type WorkspaceListResponse = z.infer<typeof WorkspaceListResponseSchema>;

export const OmniHealthServiceFlagSchema = z.object({
  "ok": z.boolean(),
  "latencyMs": z.number().int().min(0).optional(),
  "version": z.string().optional(),
  "error": z.string().optional(),
  "model": z.string().optional(),
  "memoryMb": z.number().int().min(0).optional()
});
export type OmniHealthServiceFlag = z.infer<typeof OmniHealthServiceFlagSchema>;

export const OmniHealthMlxFlagSchema = z.object({
  "ok": z.boolean(),
  "latencyMs": z.number().int().min(0).optional(),
  "version": z.string().optional(),
  "error": z.string().optional(),
  "model": z.string().optional(),
  "memoryMb": z.number().int().min(0).optional()
});
export type OmniHealthMlxFlag = z.infer<typeof OmniHealthMlxFlagSchema>;

export const OmniHealthCloudFlagSchema = z.object({
  "configured": z.boolean(),
  "baseUrl": z.string(),
  "model": z.string(),
  "provider": z.string().optional()
});
export type OmniHealthCloudFlag = z.infer<typeof OmniHealthCloudFlagSchema>;

export const OmniHealthImageGenFlagSchema = z.object({
  "ok": z.boolean(),
  "model": z.string(),
  "baseUrl": z.string(),
  "error": z.string().optional()
});
export type OmniHealthImageGenFlag = z.infer<typeof OmniHealthImageGenFlagSchema>;

export const OmniHealthMlxModelSchema = z.object({
  "id": z.string(),
  "role": z.enum(["primary", "fast"])
});
export type OmniHealthMlxModel = z.infer<typeof OmniHealthMlxModelSchema>;

export const OmniHealthEmbeddingFlagSchema = z.object({
  "mode": z.enum(["neural", "local-fallback"]),
  "provider": z.string(),
  "model": z.string(),
  "dimensions": z.number().int().min(0),
  "endpoint": z.string().nullable()
});
export type OmniHealthEmbeddingFlag = z.infer<typeof OmniHealthEmbeddingFlagSchema>;

export const OmniHealthMlxQueueSchema = z.object({
  "running": z.boolean(),
  "activeLabel": z.string().nullable(),
  "pendingCount": z.number().int().min(0),
  "completedCount": z.number().int().min(0)
});
export type OmniHealthMlxQueue = z.infer<typeof OmniHealthMlxQueueSchema>;

export const OmniModelRegistryEntrySchema = z.object({
  "kind": z.string(),
  "modelId": z.string(),
  "endpoint": z.string(),
  "downloadStatus": z.string(),
  "runtimeStatus": z.string(),
  "switchPolicy": z.string(),
  "capabilities": z.array(z.string()),
  "quantization": z.string().optional(),
  "contextWindow": z.number().int().optional(),
  "estimatedMemoryMb": z.number().int().optional()
});
export type OmniModelRegistryEntry = z.infer<typeof OmniModelRegistryEntrySchema>;

export const OmniHealthServicesSchema = z.object({
  "postgres": OmniHealthServiceFlagSchema,
  "mlxLocal": OmniHealthMlxFlagSchema,
  "mlxVlm": OmniHealthServiceFlagSchema.optional(),
  "opencodeV2": OmniHealthServiceFlagSchema,
  "cloud": OmniHealthCloudFlagSchema.optional(),
  "imageGen": OmniHealthImageGenFlagSchema.optional(),
  "embedding": OmniHealthEmbeddingFlagSchema.optional(),
  "modelRegistry": z.array(OmniModelRegistryEntrySchema).optional(),
  "mlxModels": z.array(OmniHealthMlxModelSchema).optional(),
  "mlxQueue": OmniHealthMlxQueueSchema,
  "sseConnections": z.number().int().min(0),
  "mcpToolsCount": z.number().int()
});
export type OmniHealthServices = z.infer<typeof OmniHealthServicesSchema>;

export const OmniHealthStatusSchema = z.object({
  "status": z.string(),
  "timestamp": z.string(),
  "services": OmniHealthServicesSchema
});
export type OmniHealthStatus = z.infer<typeof OmniHealthStatusSchema>;

export const PickWorkspaceFolderResponseSchema = z.object({
  "path": z.string().nullable(),
  "cancelled": z.boolean(),
  "timedOut": z.boolean().optional()
});
export type PickWorkspaceFolderResponse = z.infer<typeof PickWorkspaceFolderResponseSchema>;

export const ChatWorkspaceSkillSummarySchema = z.object({
  "name": z.string(),
  "description": z.string(),
  "source": z.enum(["inline", "workspace"]),
  "path": z.string().optional()
});
export type ChatWorkspaceSkillSummary = z.infer<typeof ChatWorkspaceSkillSummarySchema>;

export const ChatWorkspaceSkillsResponseSchema = z.object({
  "mode": z.string().optional(),
  "skills": z.array(ChatWorkspaceSkillSummarySchema)
});
export type ChatWorkspaceSkillsResponse = z.infer<typeof ChatWorkspaceSkillsResponseSchema>;

export const MCPToolSummarySchema = z.object({
  "name": z.string(),
  "serverId": z.string(),
  "description": z.string(),
  "riskLevel": z.string(),
  "inputSchema": z.record(z.string(), z.unknown())
});
export type MCPToolSummary = z.infer<typeof MCPToolSummarySchema>;

export const MCPToolsResponseSchema = z.object({
  "tools": z.array(MCPToolSummarySchema)
});
export type MCPToolsResponse = z.infer<typeof MCPToolsResponseSchema>;

export const LogStreamSummarySchema = z.object({
  "id": z.enum(["combined", "stdout", "stderr"]),
  "file": z.string(),
  "sizeBytes": z.number().int().min(0),
  "modifiedAt": z.string()
});
export type LogStreamSummary = z.infer<typeof LogStreamSummarySchema>;

export const LogsCatalogSchema = z.object({
  "dir": z.string(),
  "streams": z.array(LogStreamSummarySchema)
});
export type LogsCatalog = z.infer<typeof LogsCatalogSchema>;

export const LogTailResponseSchema = z.object({
  "stream": z.string(),
  "file": z.string(),
  "sizeBytes": z.number().int().min(0),
  "truncated": z.boolean(),
  "lines": z.number().int().min(0),
  "content": z.string()
});
export type LogTailResponse = z.infer<typeof LogTailResponseSchema>;

export const TranscriptPartKindSchema = z.enum(["text", "reasoning", "tool"]);
export type TranscriptPartKind = z.infer<typeof TranscriptPartKindSchema>;

/** The TS wrapper clamps null/NaN/negative values to 0; the raw generated schema only validates. */
export const TokenUsageSchema = z.object({
  "promptTokens": z.number().int().nullable().optional(),
  "completionTokens": z.number().int().nullable().optional()
});
export type TokenUsage = z.infer<typeof TokenUsageSchema>;

export const FormResolutionStatusSchema = z.enum(["answered", "cancelled"]);
export type FormResolutionStatus = z.infer<typeof FormResolutionStatusSchema>;

export const SessionUpdatedPayloadSchema = z.object({
  "session": SessionSchema
});
export type SessionUpdatedPayload = z.infer<typeof SessionUpdatedPayloadSchema>;

export const ModeSwitchedPayloadSchema = z.object({
  "from": InteractionModeSchema,
  "to": InteractionModeSchema,
  "bridgedMemoryCount": z.number().int().min(0)
});
export type ModeSwitchedPayload = z.infer<typeof ModeSwitchedPayloadSchema>;

export const MessageStartedPayloadSchema = z.object({
  "messageId": z.string(),
  "mode": InteractionModeSchema.optional(),
  "engine": EngineKindSchema,
  "modelId": z.string()
});
export type MessageStartedPayload = z.infer<typeof MessageStartedPayloadSchema>;

export const MessageCompletedPayloadSchema = z.object({
  "messageId": z.string(),
  "mode": InteractionModeSchema.optional(),
  "engine": EngineKindSchema,
  "modelId": z.string(),
  "content": z.string().optional(),
  "parts": z.array(TranscriptPartSchema).optional(),
  "finish": z.string().optional(),
  "error": MessageErrorSchema.optional(),
  "interrupted": z.boolean().optional(),
  "reasoning": z.string().optional(),
  "usage": TokenUsageSchema.optional()
});
export type MessageCompletedPayload = z.infer<typeof MessageCompletedPayloadSchema>;

export const MessagePartPayloadSchema = z.object({
  "messageId": z.string(),
  "part": TranscriptPartSchema
});
export type MessagePartPayload = z.infer<typeof MessagePartPayloadSchema>;

export const MessagePartDeltaKindSchema = z.enum(["text", "reasoning"]);
export type MessagePartDeltaKind = z.infer<typeof MessagePartDeltaKindSchema>;

export const MessagePartDeltaPayloadSchema = z.object({
  "messageId": z.string(),
  "partId": z.string(),
  "kind": MessagePartDeltaKindSchema,
  "delta": z.string()
});
export type MessagePartDeltaPayload = z.infer<typeof MessagePartDeltaPayloadSchema>;

export const MessageStatusPayloadSchema = z.object({
  "messageId": z.string(),
  "phase": RunPhaseSchema,
  "startedAt": z.string().datetime(),
  "toolCallId": z.string().optional(),
  "toolName": z.string().optional()
});
export type MessageStatusPayload = z.infer<typeof MessageStatusPayloadSchema>;

export const FormRequestedPayloadSchema = z.object({
  "form": FormRequestSchema
});
export type FormRequestedPayload = z.infer<typeof FormRequestedPayloadSchema>;

export const FormResolvedPayloadSchema = z.object({
  "formId": z.string(),
  "status": FormResolutionStatusSchema
});
export type FormResolvedPayload = z.infer<typeof FormResolvedPayloadSchema>;

export const ApprovalRequestedPayloadSchema = z.object({
  "request": ApprovalRequestSchema
});
export type ApprovalRequestedPayload = z.infer<typeof ApprovalRequestedPayloadSchema>;

export const ApprovalResolvedPayloadSchema = z.object({
  "request": ApprovalRequestSchema
});
export type ApprovalResolvedPayload = z.infer<typeof ApprovalResolvedPayloadSchema>;

export const MemorySyncedPayloadSchema = z.object({
  "fromMode": InteractionModeSchema,
  "toMode": InteractionModeSchema,
  "entriesSynced": z.number().int().min(0),
  "writtenEntries": z.number().int().min(0).optional()
});
export type MemorySyncedPayload = z.infer<typeof MemorySyncedPayloadSchema>;

export const HeartbeatPayloadSchema = z.object({
  "activeConnections": z.number().int().min(0),
  "serverInstanceId": z.string().optional(),
  "resyncRequired": z.boolean().optional(),
  "resyncReason": z.enum(["server_restarted", "replay_window_expired"]).optional()
});
export type HeartbeatPayload = z.infer<typeof HeartbeatPayloadSchema>;

export const ErrorPayloadSchema = z.object({
  "code": z.string(),
  "message": z.string(),
  "recoverable": z.boolean()
});
export type ErrorPayload = z.infer<typeof ErrorPayloadSchema>;

/** A prompt was accepted (HTTP 202) but is queued behind the session's active turn. The user message is persisted only when the queued turn starts executing, so clients must keep their optimistic bubble until turn.started/turn.queue.cleared reconciles it. */
export const TurnQueuedPayloadSchema = z.object({
  "messageId": z.string(),
  "content": z.string(),
  "platform": ClientPlatformSchema,
  "position": z.number().int().min(1)
});
export type TurnQueuedPayload = z.infer<typeof TurnQueuedPayloadSchema>;

/** A queued turn left the queue and started executing; its user message is now persisted. */
export const TurnStartedPayloadSchema = z.object({
  "messageId": z.string(),
  "remaining": z.number().int().min(0)
});
export type TurnStartedPayload = z.infer<typeof TurnStartedPayloadSchema>;

/** A stop (abort/truncate/delete) dropped queued turns. Their user messages were never persisted, so clients must remove the corresponding optimistic bubbles. When `messageId` is present this was a conditional cancellation of one specific queued turn (which may be in the middle of the queue). */
export const TurnQueueClearedPayloadSchema = z.object({
  "droppedCount": z.number().int().min(0),
  "messageId": z.string().optional(),
  "remaining": z.number().int().min(0).optional()
});
export type TurnQueueClearedPayload = z.infer<typeof TurnQueueClearedPayloadSchema>;

// ---------------------------------------------------------------------------
// SSE event envelope branches (from sse-events.schema.json $defs/OmniSSEEvent)
// ---------------------------------------------------------------------------

export const SessionUpdatedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("session.updated"),
  "payload": SessionUpdatedPayloadSchema
});
export type SessionUpdatedEvent = z.infer<typeof SessionUpdatedEventSchema>;

export const ModeSwitchedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("mode.switched"),
  "payload": ModeSwitchedPayloadSchema
});
export type ModeSwitchedEvent = z.infer<typeof ModeSwitchedEventSchema>;

export const MessageStartedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("message.started"),
  "payload": MessageStartedPayloadSchema
});
export type MessageStartedEvent = z.infer<typeof MessageStartedEventSchema>;

export const MessageCompletedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("message.completed"),
  "payload": MessageCompletedPayloadSchema
});
export type MessageCompletedEvent = z.infer<typeof MessageCompletedEventSchema>;

export const MessagePartStartedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("message.part.started"),
  "payload": MessagePartPayloadSchema
});
export type MessagePartStartedEvent = z.infer<typeof MessagePartStartedEventSchema>;

export const MessagePartUpdatedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("message.part.updated"),
  "payload": MessagePartPayloadSchema
});
export type MessagePartUpdatedEvent = z.infer<typeof MessagePartUpdatedEventSchema>;

export const MessagePartDeltaEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("message.part.delta"),
  "payload": MessagePartDeltaPayloadSchema
});
export type MessagePartDeltaEvent = z.infer<typeof MessagePartDeltaEventSchema>;

export const CodeDiffEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("code.diff"),
  "payload": CodeDiffPayloadSchema
});
export type CodeDiffEvent = z.infer<typeof CodeDiffEventSchema>;

export const FormRequestedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("form.requested"),
  "payload": FormRequestedPayloadSchema
});
export type FormRequestedEvent = z.infer<typeof FormRequestedEventSchema>;

export const FormResolvedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("form.resolved"),
  "payload": FormResolvedPayloadSchema
});
export type FormResolvedEvent = z.infer<typeof FormResolvedEventSchema>;

export const ApprovalRequestedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("approval.requested"),
  "payload": ApprovalRequestedPayloadSchema
});
export type ApprovalRequestedEvent = z.infer<typeof ApprovalRequestedEventSchema>;

export const ApprovalResolvedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("approval.resolved"),
  "payload": ApprovalResolvedPayloadSchema
});
export type ApprovalResolvedEvent = z.infer<typeof ApprovalResolvedEventSchema>;

export const MemorySyncedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("memory.synced"),
  "payload": MemorySyncedPayloadSchema
});
export type MemorySyncedEvent = z.infer<typeof MemorySyncedEventSchema>;

export const HeartbeatEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("heartbeat"),
  "payload": HeartbeatPayloadSchema
});
export type HeartbeatEvent = z.infer<typeof HeartbeatEventSchema>;

export const TurnQueuedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("turn.queued"),
  "payload": TurnQueuedPayloadSchema
});
export type TurnQueuedEvent = z.infer<typeof TurnQueuedEventSchema>;

export const TurnStartedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("turn.started"),
  "payload": TurnStartedPayloadSchema
});
export type TurnStartedEvent = z.infer<typeof TurnStartedEventSchema>;

export const TurnQueueClearedEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("turn.queue.cleared"),
  "payload": TurnQueueClearedPayloadSchema
});
export type TurnQueueClearedEvent = z.infer<typeof TurnQueueClearedEventSchema>;

export const MessageStatusEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("message.status"),
  "payload": MessageStatusPayloadSchema
});
export type MessageStatusEvent = z.infer<typeof MessageStatusEventSchema>;

export const ErrorEventSchema = z.object({
  "eventId": z.string(),
  "sessionId": z.string(),
  "timestamp": z.string().datetime(),
  "type": z.literal("error"),
  "payload": ErrorPayloadSchema
});
export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

/** Ordered zod object branches of the SSE event union (for wrapper overrides). */
export const OMNI_SSE_EVENT_BRANCH_SCHEMAS = [
  SessionUpdatedEventSchema,
  ModeSwitchedEventSchema,
  MessageStartedEventSchema,
  MessageCompletedEventSchema,
  MessagePartStartedEventSchema,
  MessagePartUpdatedEventSchema,
  MessagePartDeltaEventSchema,
  CodeDiffEventSchema,
  FormRequestedEventSchema,
  FormResolvedEventSchema,
  ApprovalRequestedEventSchema,
  ApprovalResolvedEventSchema,
  MemorySyncedEventSchema,
  HeartbeatEventSchema,
  TurnQueuedEventSchema,
  TurnStartedEventSchema,
  TurnQueueClearedEventSchema,
  MessageStatusEventSchema,
  ErrorEventSchema,
] as const;

/// Typed SSE event union. TS emits a strict z.discriminatedUnion on `type`; Swift keeps a handwritten tolerant OmniSSEEvent enum (see Contracts.swift) built from these payloads.
export const OmniSSEEventSchema = z.discriminatedUnion("type", [
  SessionUpdatedEventSchema,
  ModeSwitchedEventSchema,
  MessageStartedEventSchema,
  MessageCompletedEventSchema,
  MessagePartStartedEventSchema,
  MessagePartUpdatedEventSchema,
  MessagePartDeltaEventSchema,
  CodeDiffEventSchema,
  FormRequestedEventSchema,
  FormResolvedEventSchema,
  ApprovalRequestedEventSchema,
  ApprovalResolvedEventSchema,
  MemorySyncedEventSchema,
  HeartbeatEventSchema,
  TurnQueuedEventSchema,
  TurnStartedEventSchema,
  TurnQueueClearedEventSchema,
  MessageStatusEventSchema,
  ErrorEventSchema,
]);
export type OmniSSEEvent = z.infer<typeof OmniSSEEventSchema>;
export type OmniSSEEventType = OmniSSEEvent["type"];
