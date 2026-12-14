import type { InteractionMode, SendMessageRequest } from "@matrix-agent/shared-types";

export function routeTurn(input: SendMessageRequest): { mode: InteractionMode; input: SendMessageRequest } {
  return { mode: input.turnMode === "code" ? "code" : "chat", input };
}
