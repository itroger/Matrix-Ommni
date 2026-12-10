import type { ActiveStreamToolSnapshot, TranscriptPart } from "@matrix-agent/shared-types";

/**
 * Builds ordered assistant parts from flattened fields. Used only when an
 * engine settles a turn without streaming part events (e.g. OpenCode's
 * non-authoritative reconciliation path), so persistence stays parts-only.
 */
export function buildAssistantParts(input: {
  id: string;
  content: string;
  reasoning: string;
  tools?: ActiveStreamToolSnapshot[];
}): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  if (input.reasoning.trim()) {
    parts.push({
      kind: "reasoning",
      partId: `${input.id}:reasoning`,
      text: input.reasoning,
    });
  }
  for (const tool of input.tools ?? []) {
    parts.push({
      kind: "tool",
      partId: tool.callId,
      callId: tool.callId,
      toolName: tool.toolName,
      args: tool.args,
      status: tool.status,
      ...(tool.result !== undefined ? { result: tool.result } : {}),
      startedAt: tool.startedAt,
      ...(tool.completedAt ? { completedAt: tool.completedAt } : {}),
    });
  }
  if (input.content) {
    parts.push({ kind: "text", partId: `${input.id}:content`, text: input.content });
  }
  return parts;
}

/**
 * Prefers streamed parts, falling back to flattened fields only when the
 * engine produced no ordered parts at all.
 */
export function ensureAssistantParts(input: {
  id: string;
  parts: TranscriptPart[];
  content: string;
  reasoning: string;
  tools?: ActiveStreamToolSnapshot[];
}): TranscriptPart[] {
  if (input.parts.length > 0) return input.parts;
  return buildAssistantParts(input);
}
