import type { InteractionMode, SendMessageRequest } from "@matrix-agent/shared-types";

/** The UI records the failure, but the model never received this turn. */
export class TurnNotDispatchedError extends Error {}

export function routeTurn(input: SendMessageRequest): { mode: InteractionMode; input: SendMessageRequest } {
  return { mode: input.turnMode === "code" ? "code" : "chat", input };
}
