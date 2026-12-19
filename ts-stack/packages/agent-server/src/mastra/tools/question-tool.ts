import {
  type AskUserSuspendPayload,
  askUserTool,
  type ToolHooks,
  validateToolInput,
} from "@mastra/core/tools";
import type { FormField } from "@matrix-agent/shared-types";

// The SDK accepts singleton and duplicate labels. Matrix submits labels as values,
// so reject ambiguous choices before suspension and let the model correct them.
export function readQuestion(input: unknown): AskUserSuspendPayload | undefined {
  const { data } = validateToolInput(askUserTool.inputSchema, input);
  if (!data) return;
  const labels = data.options?.map((option) => option.label.trim()) ?? [];
  if (
    !data.question.trim() ||
    labels.length === 1 ||
    labels.length > 8 ||
    labels.some((label) => !label) ||
    new Set(labels).size !== labels.length ||
    (!labels.length && data.selectionMode)
  ) {
    return;
  }
  return data;
}

export const questionHooks: ToolHooks = {
  beforeToolCall({ toolName, input, context }) {
    if (toolName !== askUserTool.id) return;
    // ask_user accepts only string/string[]. Empty answers cannot pass the
    // form gate, so consume this cancellation marker before tool execution.
    if (
      context &&
      typeof context === "object" &&
      "resumeData" in context &&
      context.resumeData === ""
    ) {
      return {
        proceed: false,
        output: { isError: true, content: "The user dismissed this question" },
      };
    }
    if (!readQuestion(input)) {
      return {
        proceed: false,
        output: {
          isError: true,
          content:
            "Retry ask_user with one clear question and 2-8 distinct answer labels. Put each answer in its own option, not in a category description. For free text omit options and selectionMode.",
        },
      };
    }
  },
};

export function buildQuestionFormFields(questions: readonly AskUserSuspendPayload[]): FormField[] {
  return questions.map(({ question, options, selectionMode }, index) => ({
    key: `q${index}`,
    type: selectionMode === "multi_select" && options?.length ? "multiselect" : "string",
    title: `问题 ${index + 1}`,
    description: question,
    required: true,
    ...(options?.length
      ? {
          options: options.map(({ label, description }) => ({
            label,
            value: label,
            ...(description ? { description } : {}),
          })),
        }
      : {}),
  }));
}
