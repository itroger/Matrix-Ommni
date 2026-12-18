import { z } from "zod";
import { RagIngestRequestSchema as GeneratedRagIngestRequestSchema } from "./generated/contracts.ts";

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

export const RagIngestRequestSchema = GeneratedRagIngestRequestSchema.refine(
  (data) => Boolean(data.path?.trim()) || Boolean(data.content?.trim()),
  {
    message: "Provide either `path` (file or directory) or `content` (raw text) to ingest.",
  },
).refine(
  (data) =>
    data.overlap === undefined || data.chunkSize === undefined || data.overlap < data.chunkSize,
  { message: "`overlap` must be smaller than `chunkSize`" },
);
export type RagIngestRequest = z.infer<typeof RagIngestRequestSchema>;

export type {
  AgentNetworkRunResult,
  EvalAverages,
  EvalBatchItemResult,
  EvalBatchResult,
  EvalBatchThresholdResult,
  EvalDatasetItem,
  EvalMetricInfo,
  EvalMetricName,
  EvalRunRecord,
  EvalScores,
  EvalSummary,
  EvalsBatchRequest,
  EvalsRunRequest,
  MemorySearchHit,
  NetworkInteractionEntry,
  NetworkRunRequest,
  RagDocType,
  RagDocumentSummary,
  RagExtractConfig,
  RagIngestFileEntry,
  RagIngestFileStatus,
  RagIngestPathResult,
  RagIngestTextResult,
  RagQueryMode,
  RagQueryRequest,
  RagRerankWeights,
  RagSearchHit,
  RagStats,
  SpecialistAgentInfo,
  TelemetryOperationStats,
  TelemetrySpanRecord,
  TelemetrySummary,
  UpsertWorkingMemoryRequest,
  VoiceProviderInfo,
  VoiceRealtimeInfo,
  VoiceSpeaker,
  VoiceStatus,
  VoiceSttResult,
  VoiceTtsRequest,
  WorkflowRunOutput,
  WorkflowRunResult,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
  WorkflowSuspendPayload,
} from "./generated/contracts.ts";
export {
  AgentNetworkRunResultSchema,
  EvalAveragesSchema,
  EvalBatchItemResultSchema,
  EvalBatchResultSchema,
  EvalBatchThresholdResultSchema,
  EvalDatasetItemSchema,
  EvalMetricInfoSchema,
  EvalMetricNameSchema,
  EvalRunRecordSchema,
  EvalScoresSchema,
  EvalSummarySchema,
  EvalsBatchRequestSchema,
  EvalsRunRequestSchema,
  MemorySearchHitSchema,
  NetworkInteractionEntrySchema,
  NetworkRunRequestSchema,
  RagDocTypeSchema,
  RagDocumentSummarySchema,
  RagExtractConfigSchema,
  RagIngestFileEntrySchema,
  RagIngestFileStatusSchema,
  RagIngestPathResultSchema,
  RagIngestTextResultSchema,
  RagQueryModeSchema,
  RagQueryRequestSchema,
  RagRerankWeightsSchema,
  RagSearchHitSchema,
  RagStatsSchema,
  SpecialistAgentInfoSchema,
  TelemetryOperationStatsSchema,
  TelemetrySpanRecordSchema,
  TelemetrySummarySchema,
  UpsertWorkingMemoryRequestSchema,
  VoiceProviderInfoSchema,
  VoiceRealtimeInfoSchema,
  VoiceSpeakerSchema,
  VoiceStatusSchema,
  VoiceSttResultSchema,
  VoiceTtsRequestSchema,
  WorkflowRunOutputSchema,
  WorkflowRunResultSchema,
  WorkflowStreamEventEnvelopeSchema,
  WorkflowSummarySchema,
  WorkflowSuspendPayloadSchema,
} from "./generated/contracts.ts";
