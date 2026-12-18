import { type ProcessLLMRequestArgs, TokenLimiterProcessor } from "@mastra/core/processors";

type PromptMessage = ProcessLLMRequestArgs["prompt"][number];
type PromptPart = Extract<PromptMessage, { role: "assistant" | "tool" }>["content"][number];
type ToolResult = Extract<PromptPart, { type: "tool-result" }>;

/**
 * Wraps raw/legacy tool outputs into the `{ type, value }` envelope expected by
 * Mastra's prompt types.
 *
 * Maintenance note (verified against @mastra/core@1.90.0):
 * - Native gap: toModelOutput/prompt typing requires a ToolResultOutput envelope,
 *   while historical @mastra/mcp rows can contain unwrapped raw results.
 * - Matrix scenario: MCP tools and historical tool messages must pass native
 *   TokenLimiterProcessor without changing stored history.
 * - Delete when native Mastra prompt normalization accepts raw outputs directly.
 * - Regression tests: tests/mastra-memory.test.ts, tests/mastra-upgrade-compat.test.ts.
 */
export function wrapToolModelOutput(value: unknown): ToolResult["output"] {
  if (typeof value === "string") return { type: "text", value };
  return { type: "json", value: JSON.parse(JSON.stringify(value) ?? "null") };
}

function normalizeLegacyToolResult<Part extends PromptPart>(part: Part): Part | ToolResult {
  if (part.type !== "tool-result") return part;
  const output: unknown = part.output;
  if (output && typeof output === "object" && "type" in output) {
    if (output.type === "execution-denied") return part;
    if ("value" in output) {
      if (output.type === "json" || output.type === "error-json") return part;
      if (
        (output.type === "text" || output.type === "error-text") &&
        typeof output.value === "string"
      )
        return part;
      if (output.type === "content" && Array.isArray(output.value)) return part;
    }
  }
  // Older MCP history can contain the raw result where Mastra expects an output envelope.
  return { ...part, output: wrapToolModelOutput(output) };
}

/** Normalize historical MCP results until Mastra wraps them for providers.
 * Core 1.90 handles V3 denials, token counting and trimming directly.
 */
export class MatrixTokenLimiter extends TokenLimiterProcessor {
  override async processLLMRequest(args: ProcessLLMRequestArgs) {
    const prompt = args.prompt.map((message): PromptMessage => {
      if (message.role !== "tool" && message.role !== "assistant") return message;
      // Narrow each role separately to preserve its allowed content types.
      const updated: PromptMessage =
        message.role === "tool"
          ? { ...message, content: message.content.map(normalizeLegacyToolResult) }
          : { ...message, content: message.content.map(normalizeLegacyToolResult) };
      return updated.content.every((part, index) => part === message.content[index])
        ? message
        : updated;
    });
    const result = await super.processLLMRequest({ ...args, prompt });
    if (!result?.prompt && prompt.some((message, index) => message !== args.prompt[index])) {
      return { ...result, prompt };
    }
    return result;
  }
}
