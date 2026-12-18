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

export const RefinedRagIngestRequestSchema = GeneratedRagIngestRequestSchema.refine(
  (data) => Boolean(data.path?.trim()) || Boolean(data.content?.trim()),
  {
    message: "Provide either `path` (file or directory) or `content` (raw text) to ingest.",
  },
).refine(
  (data) =>
    data.overlap === undefined || data.chunkSize === undefined || data.overlap < data.chunkSize,
  { message: "`overlap` must be smaller than `chunkSize`" },
);
export type RefinedRagIngestRequest = z.infer<typeof RefinedRagIngestRequestSchema>;
