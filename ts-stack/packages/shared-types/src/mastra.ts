import { z } from "zod";
import {
  RagIngestRequestSchema as GeneratedRagIngestRequestSchema,
} from "./generated/contracts.ts";

/**
 * Wire types are GENERATED from contracts/schemas/mastra.schema.json
 * (bun contracts/codegen/generate.ts). Hand-maintained below are only the
 * cross-field refinements that JSON Schema cannot express cleanly:
 *
 *  - workflow run/resume inputs must be objects (not arrays/strings);
 *  - a RAG ingest must provide either `path` or `content`;
 *  - `overlap` must be smaller than `chunkSize`.
 */

/** Workflow input payloads are free-form objects handed to Mastra runs. */
const WorkflowInputDataSchema = z
  .record(z.string(), z.unknown())
  .refine((value) => !Array.isArray(value), { message: "Workflow input must be an object" });

export const RunWorkflowRequestSchema = WorkflowInputDataSchema;
export type RunWorkflowRequest = z.infer<typeof RunWorkflowRequestSchema>;

export const ResumeWorkflowRequestSchema = z.object({
  stepId: z.string().min(1).max(200).default("approval-gate"),
  resumeData: WorkflowInputDataSchema.default({}),
});
export type ResumeWorkflowRequest = z.infer<typeof ResumeWorkflowRequestSchema>;

export const RagIngestRequestSchema = GeneratedRagIngestRequestSchema
  .refine((data) => Boolean(data.path?.trim()) || Boolean(data.content?.trim()), {
    message: "Provide either `path` (file or directory) or `content` (raw text) to ingest.",
  })
  .refine(
    (data) =>
      data.overlap === undefined || data.chunkSize === undefined || data.overlap < data.chunkSize,
    { message: "`overlap` must be smaller than `chunkSize`" },
  );
export type RagIngestRequest = z.infer<typeof RagIngestRequestSchema>;

export {
  RagDocTypeSchema,
  RagQueryModeSchema,
  RagExtractConfigSchema,
  RagRerankWeightsSchema,
  UpsertWorkingMemoryRequestSchema,
  RagQueryRequestSchema,
  NetworkRunRequestSchema,
  EvalMetricNameSchema,
  EvalsRunRequestSchema,
  EvalDatasetItemSchema,
  EvalsBatchRequestSchema,
  MemorySearchHitSchema,
  WorkflowSummarySchema,
  WorkflowSuspendPayloadSchema,
  WorkflowRunOutputSchema,
  WorkflowStreamEventEnvelopeSchema,
  WorkflowRunResultSchema,
  RagStatsSchema,
  RagDocumentSummarySchema,
  RagSearchHitSchema,
  RagIngestFileStatusSchema,
  RagIngestFileEntrySchema,
  RagIngestPathResultSchema,
  RagIngestTextResultSchema,
  SpecialistAgentInfoSchema,
  EvalScoresSchema,
  EvalRunRecordSchema,
  EvalAveragesSchema,
  EvalSummarySchema,
  EvalMetricInfoSchema,
  EvalBatchThresholdResultSchema,
  EvalBatchItemResultSchema,
  EvalBatchResultSchema,
  NetworkInteractionEntrySchema,
  AgentNetworkRunResultSchema,
  AgentNetworkStreamEventTypeSchema,
  AgentNetworkStreamEventSchema,
  TelemetrySpanRecordSchema,
  TelemetryOperationStatsSchema,
  TelemetrySummarySchema,
  VoiceSpeakerSchema,
  VoiceProviderInfoSchema,
  VoiceRealtimeInfoSchema,
  VoiceStatusSchema,
  VoiceTtsRequestSchema,
  VoiceSttResultSchema,
} from "./generated/contracts.ts";

export type {
  RagDocType,
  RagQueryMode,
  RagExtractConfig,
  RagRerankWeights,
  UpsertWorkingMemoryRequest,
  RagQueryRequest,
  NetworkRunRequest,
  EvalMetricName,
  EvalsRunRequest,
  EvalDatasetItem,
  EvalsBatchRequest,
  MemorySearchHit,
  WorkflowSummary,
  WorkflowSuspendPayload,
  WorkflowRunOutput,
  WorkflowStreamEventEnvelope,
  WorkflowRunResult,
  RagStats,
  RagDocumentSummary,
  RagSearchHit,
  RagIngestFileStatus,
  RagIngestFileEntry,
  RagIngestPathResult,
  RagIngestTextResult,
  SpecialistAgentInfo,
  EvalScores,
  EvalRunRecord,
  EvalAverages,
  EvalSummary,
  EvalMetricInfo,
  EvalBatchThresholdResult,
  EvalBatchItemResult,
  EvalBatchResult,
  NetworkInteractionEntry,
  AgentNetworkRunResult,
  AgentNetworkStreamEventType,
  AgentNetworkStreamEvent,
  TelemetrySpanRecord,
  TelemetryOperationStats,
  TelemetrySummary,
  VoiceSpeaker,
  VoiceProviderInfo,
  VoiceRealtimeInfo,
  VoiceStatus,
  VoiceTtsRequest,
  VoiceSttResult,
} from "./generated/contracts.ts";
