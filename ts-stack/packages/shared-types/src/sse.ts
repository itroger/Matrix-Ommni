import { z } from "zod";
import { ApprovalRequestSchema } from "./approval.ts";
import { EngineKindSchema, InteractionModeSchema, SessionSchema } from "./interaction.ts";

const BaseSSEEnvelope = z.object({
  eventId: z.string(),
  sessionId: z.string(),
  timestamp: z.string().datetime(),
});

export const CodeDiffPayloadSchema = z.object({
  filePath: z.string(),
  originalContent: z.string(),
  modifiedContent: z.string(),
  unifiedDiff: z.string(),
  language: z.string().optional(),
  /** Assistant message that produced this diff (for precise Web attachment). */
  messageId: z.string().optional(),
});
export type CodeDiffPayload = z.infer<typeof CodeDiffPayloadSchema>;

export const CodeDiagnosticSchema = z.object({
  filePath: z.string(),
  line: z.number().int().nonnegative(),
  column: z.number().int().nonnegative(),
  severity: z.enum(["error", "warning", "info", "hint"]),
  message: z.string(),
  source: z.string().optional(),
});
export type CodeDiagnostic = z.infer<typeof CodeDiagnosticSchema>;

export const OmniSSEEventSchema = z.discriminatedUnion("type", [
  BaseSSEEnvelope.extend({
    type: z.literal("session.updated"),
    payload: z.object({ session: SessionSchema }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("mode.switched"),
    payload: z.object({
      from: InteractionModeSchema,
      to: InteractionModeSchema,
      bridgedMemoryCount: z.number().int().nonnegative(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("message.started"),
    payload: z.object({
      messageId: z.string(),
      engine: EngineKindSchema,
      modelId: z.string(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("message.delta"),
    payload: z.object({
      messageId: z.string(),
      delta: z.string(),
      reasoningDelta: z.string().optional(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("message.completed"),
    payload: z.object({
      messageId: z.string(),
      content: z.string(),
      engine: EngineKindSchema,
      modelId: z.string(),
      /** Authoritative reasoning text (reconciles missed reasoning deltas). */
      reasoning: z.string().optional(),
      usage: z
        .object({
          promptTokens: z
            .number()
            .nullable()
            .transform((v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0)),
          completionTokens: z
            .number()
            .nullable()
            .transform((v) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.trunc(v)) : 0)),
        })
        .optional(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("tool.call"),
    payload: z.object({
      callId: z.string(),
      engine: EngineKindSchema,
      toolName: z.string(),
      args: z.record(z.unknown()),
      messageId: z.string().optional(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("tool.result"),
    payload: z.object({
      callId: z.string(),
      engine: EngineKindSchema,
      toolName: z.string(),
      ok: z.boolean(),
      result: z.unknown(),
      messageId: z.string().optional(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("code.diff"),
    payload: CodeDiffPayloadSchema,
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("code.diagnostics"),
    payload: z.object({
      diagnostics: z.array(CodeDiagnosticSchema),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("approval.requested"),
    payload: z.object({
      request: ApprovalRequestSchema,
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("approval.resolved"),
    payload: z.object({
      request: ApprovalRequestSchema,
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("memory.synced"),
    payload: z.object({
      fromMode: InteractionModeSchema,
      toMode: InteractionModeSchema,
      entriesSynced: z.number().int().nonnegative(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("heartbeat"),
    payload: z.object({
      activeConnections: z.number().int().nonnegative(),
    }),
  }),
  BaseSSEEnvelope.extend({
    type: z.literal("error"),
    payload: z.object({
      code: z.string(),
      message: z.string(),
      recoverable: z.boolean(),
    }),
  }),
]);

export type OmniSSEEvent = z.infer<typeof OmniSSEEventSchema>;
export type OmniSSEEventType = OmniSSEEvent["type"];
