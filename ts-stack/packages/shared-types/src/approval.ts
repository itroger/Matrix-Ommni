import { z } from "zod";
import { ClientPlatformSchema, EngineKindSchema } from "./interaction.ts";

export const ApprovalRiskLevelSchema = z.enum(["low", "medium", "high", "critical"]);
export type ApprovalRiskLevel = z.infer<typeof ApprovalRiskLevelSchema>;

export const ApprovalStatusSchema = z.enum(["pending", "approved", "denied", "expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const ApprovalDecisionSchema = z.enum(["approve_once", "approve_session", "deny"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

export const ApprovalRequestSchema = z.object({
  id: z.string().uuid(),
  sessionId: z.string().uuid(),
  engine: EngineKindSchema,
  toolName: z.string(),
  riskLevel: ApprovalRiskLevelSchema,
  summary: z.string(),
  payload: z.record(z.unknown()),
  status: ApprovalStatusSchema,
  decidedByPlatform: ClientPlatformSchema.nullable(),
  reason: z.string().nullable(),
  expiresAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  decidedAt: z.string().datetime().nullable(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalDecisionRequestSchema = z.object({
  decision: ApprovalDecisionSchema,
  platform: ClientPlatformSchema,
  reason: z.string().max(500).optional(),
});
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequestSchema>;
