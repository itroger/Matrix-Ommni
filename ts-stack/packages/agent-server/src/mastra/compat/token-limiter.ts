import { type ProcessLLMRequestArgs, TokenLimiterProcessor } from "@mastra/core/processors";

type PromptMessage = ProcessLLMRequestArgs["prompt"][number];
type PromptPart = Extract<PromptMessage, { role: "assistant" | "tool" }>["content"][number];
type ToolResult = Extract<PromptPart, { type: "tool-result" }>;

/**
 * Wraps raw/legacy tool outputs into the `{ type, value }` envelope expected by
 * Mastra's prompt types and token counting.
 *
 * Maintenance note (verified against @mastra/core@1.89.0):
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
 * Maintenance note (verified against @mastra/core@1.89.0):
 * - Native gap: `countPromptMessageTokens()` handles native `text`,
 *   `error-text`, `json`, `error-json`, and `content` outputs, then assumes
 *   `part.output.value` is iterable. V3 `{ type: "execution-denied", reason? }`
 *   and legacy unwrapped MCP results throw `TypeError` or are not normalized.
 * - Matrix scenario: approval denials and historical MCP messages can appear in
 *   persisted prompt history; trimming must stay transient and restore original
 *   output shapes without implementing a second limiter.
 * - Delete when native `TokenLimiterProcessor` handles execution-denied and
 *   legacy results (the compat probe reports `obsolete` automatically).
 * - Regression tests: tests/mastra-memory.test.ts, tests/mastra-upgrade-compat.test.ts.
 */
export class MatrixTokenLimiter extends TokenLimiterProcessor {
  override async processLLMRequest(args: ProcessLLMRequestArgs) {
    const originals = new Map<PromptMessage, PromptMessage>();
    function mapParts(
      message: PromptMessage,
      transform: typeof countablePromptPart,
    ): PromptMessage {
      if (message.role !== "tool" && message.role !== "assistant") return message;
      // Keep role and content correlated so TypeScript narrows tool-result arrays.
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
