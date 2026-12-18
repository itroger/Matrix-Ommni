import type { TurnDeadline } from "../../engines/turn-deadline.ts";
import type { MatrixMCPHub } from "../../mcp/mastra-mcp.ts";
import type { ToolPartEmitter } from "../tools/chat-tools.ts";

/**
 * Runs the PUP auto-image turn's single `image.generate` call outside the
 * agent loop, suspending the idle deadline for the image model's own budget.
 */
export async function generatePupAutoImage(args: {
  sessionId: string;
  prompt: string;
  deadline?: TurnDeadline;
  toolEmitter: ToolPartEmitter;
  mcpHub: Pick<MatrixMCPHub, "invokeTool">;
}): Promise<void> {
  const { sessionId, prompt, deadline, toolEmitter, mcpHub } = args;
  const callId = crypto.randomUUID();
  const toolName = "image.generate";
  const toolArgs = { prompt, upsample: false };
  toolEmitter.emitToolStarted(sessionId, callId, toolName, toolArgs);
  deadline?.suspend();
  try {
    const result = await mcpHub.invokeTool(toolName, toolArgs);
    toolEmitter.emitToolResult(sessionId, callId, toolName, true, result);
  } catch (err) {
    const errorPayload = { error: err instanceof Error ? err.message : String(err) };
    toolEmitter.emitToolResult(sessionId, callId, toolName, false, errorPayload);
  } finally {
    toolEmitter.deleteToolPart(sessionId, callId);
    deadline?.resume();
  }
}
