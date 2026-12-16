import { type ProcessLLMRequestArgs, TokenLimiterProcessor } from "@mastra/core/processors";

type PromptMessage = ProcessLLMRequestArgs["prompt"][number];
type PromptPart = Extract<PromptMessage, { role: "assistant" | "tool" }>["content"][number];
type ToolResult = Extract<PromptPart, { type: "tool-result" }>;

/**
 * Wraps raw/legacy tool outputs into the `{ type, value }` envelope expected by
 * Mastra's prompt types and token counting.
 *
 * Compatibility note: older `@mastra/mcp` history can persist raw results
 * where Mastra expects a model-output envelope. Re-audit on Mastra upgrade.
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

function countablePromptPart<Part extends PromptPart>(part: Part): Part | ToolResult {
  if (part.type !== "tool-result") return part;
  // Mastra 1.89 types this hook as V2, but it also receives V3 denial outputs.
  const output = part.output as
    | ToolResult["output"]
    | { type: "execution-denied"; reason?: string };
  if (output.type !== "execution-denied") return part;
  return {
    ...part,
    output: { type: "error-text", value: output.reason ?? "Tool execution denied" },
  };
}

/**
 * Compatibility subclass of `@mastra/core/processors` `TokenLimiterProcessor`.
 *
 * Verified against `@mastra/core@1.89.0`:
 * - `TokenLimiterProcessor.countPromptMessageTokens()` handles `text`,
 *   `error-text`, `json`, and `error-json` `tool-result` outputs, then falls
 *   through to `for (const entry of part.output.value)` assuming a `content`
 *   array. When V3 `{ type: "execution-denied", reason? }` (no `.value` array)
 *   or legacy unwrapped MCP tool results arrive in prompt history, the native
 *   processor throws `TypeError: part.output.value is not iterable`.
 * - Re-audit on Mastra upgrade (AGENTS.md Rule 16); delete once native
 *   `TokenLimiterProcessor` handles `execution-denied` and legacy results.
 */
export class MatrixTokenLimiter extends TokenLimiterProcessor {
  override async processLLMRequest(args: ProcessLLMRequestArgs) {
    const originals = new Map<PromptMessage, PromptMessage>();
    function mapParts(
      message: PromptMessage,
      transform: typeof countablePromptPart,
    ): PromptMessage {
      if (message.role !== "tool" && message.role !== "assistant") return message;
      // Keep role and content correlated for the provider prompt types.
      const updated: PromptMessage =
        message.role === "tool"
          ? { ...message, content: message.content.map(transform) }
          : { ...message, content: message.content.map(transform) };
      return updated.content.every((part, index) => part === message.content[index])
        ? message
        : updated;
    }

    const normalizedPrompt = args.prompt.map((message) =>
      mapParts(message, normalizeLegacyToolResult),
    );
    const prompt = normalizedPrompt.map((message) => {
      const countableMessage = mapParts(message, countablePromptPart);
      if (countableMessage === message) return message;
      originals.set(countableMessage, message);
      return countableMessage;
    });
    const result = await super.processLLMRequest({ ...args, prompt });
    if (!result?.prompt) {
      return normalizedPrompt.some((message, index) => message !== args.prompt[index])
        ? { ...result, prompt: normalizedPrompt }
        : result;
    }
    if (originals.size === 0) return result;
    return { ...result, prompt: result.prompt.map((message) => originals.get(message) ?? message) };
  }
}
