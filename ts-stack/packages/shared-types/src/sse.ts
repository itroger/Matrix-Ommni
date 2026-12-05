import { z } from "zod";
import {
  CodeDiffPayloadSchema,
  FormFieldSchema,
  FormOptionSchema,
  FormRequestSchema,
  MessageCompletedEventSchema,
  MessageCompletedPayloadSchema,
  OMNI_SSE_EVENT_BRANCH_SCHEMAS,
  TokenUsageSchema,
  TranscriptPartSchema,
} from "./generated/contracts.ts";

/**
 * Wire types are GENERATED from contracts/schemas/sse-events.schema.json
 * (bun contracts/codegen/generate.ts). The only hand-maintained logic here is
 * the `message.completed` usage-token clamp, which is not expressible in
 * JSON Schema (it is a transform, not a validation).
 */

export {
  TranscriptPartSchema,
  CodeDiffPayloadSchema,
  TokenUsageSchema,
  FormOptionSchema,
  FormFieldSchema,
  FormRequestSchema,
} from "./generated/contracts.ts";

export type {
  TranscriptPart,
  CodeDiffPayload,
  TokenUsage,
  FormOption,
  FormField,
  FormRequest,
} from "./generated/contracts.ts";

/** Clamps null/NaN/negative token counts to a non-negative integer. */
const clampedTokenCount = (value: number | null): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

/** Generated `message.completed` branch, with the usage-token clamp applied. */
const MessageCompletedEventClampedSchema = MessageCompletedEventSchema.extend({
  payload: MessageCompletedPayloadSchema.extend({
    usage: z
      .object({
        promptTokens: z.number().nullable().transform(clampedTokenCount),
        completionTokens: z.number().nullable().transform(clampedTokenCount),
      })
      .optional(),
  }),
});

/** Swaps the raw `message.completed` branch type for the clamped variant. */
type SwapMessageCompleted<T extends readonly unknown[]> = {
  [K in keyof T]: T[K] extends typeof MessageCompletedEventSchema
    ? typeof MessageCompletedEventClampedSchema
    : T[K];
};
type Mutable<T extends readonly unknown[]> = { -readonly [K in keyof T]: T[K] };

const sseEventBranches = OMNI_SSE_EVENT_BRANCH_SCHEMAS.map((branch) =>
  branch.shape.type.value === "message.completed" ? MessageCompletedEventClampedSchema : branch,
) as unknown as Mutable<SwapMessageCompleted<typeof OMNI_SSE_EVENT_BRANCH_SCHEMAS>>;

export const OmniSSEEventSchema = z.discriminatedUnion("type", sseEventBranches);
export type OmniSSEEvent = z.infer<typeof OmniSSEEventSchema>;
export type OmniSSEEventType = OmniSSEEvent["type"];
