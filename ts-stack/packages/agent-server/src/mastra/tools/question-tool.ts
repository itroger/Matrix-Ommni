import { createTool } from "@mastra/core/tools";
import type { FormField } from "@matrix-agent/shared-types";
import { z } from "zod";

import type { QuestionAnswer } from "../../forms/question-gate.ts";

export const QUESTION_TOOL_ID = "question";

const questionOptionSchema = z.object({
  label: z.string().trim().min(1).max(120).describe("Display text (1-5 words, concise)"),
  description: z.string().trim().max(500).default("").describe("Explanation of choice"),
});

const questionPromptSchema = z.object({
  question: z.string().trim().min(1).max(1000).describe("Complete question"),
  header: z
    .string()
    .trim()
    .max(60)
    .optional()
    .describe("Very short label (max 30 chars recommended)"),
  options: z
    .array(questionOptionSchema)
    .max(8)
    .default([])
    .describe("Available choices; empty asks for free-form text"),
  multiple: z.boolean().optional().describe("Allow selecting multiple choices"),
});

export type QuestionPromptInput = z.infer<typeof questionPromptSchema>;

/** Maps the canonical OpenCode-compatible question schema onto Matrix form fields. */
export function buildQuestionFormFields(
  questions: readonly QuestionPromptInput[],
  keyPrefix = "q",
): FormField[] {
  return questions.map((item, index) => {
    const header = item.header?.trim();
    const options = item.options
      .filter((option) => option.label.trim().length > 0)
      .map((option) => ({
        value: option.label,
        label: option.label,
        ...(option.description?.trim() ? { description: option.description.trim() } : {}),
      }));
    const field: FormField = {
      key: `${keyPrefix}${index}`,
      type: item.multiple && options.length > 0 ? "multiselect" : "string",
      title: header || `问题 ${index + 1}`,
      description: item.question.trim(),
      required: true,
      ...(options.length > 0 ? { options } : {}),
    };
    return field;
  });
}

function cleanQuoted(text: string): string {
  return text.replace(/"/g, "'");
}

/** Formats answers in OpenCode's canonical summary text so transcript cards highlight choices. */
export function formatQuestionAnswers(
  questions: readonly QuestionPromptInput[],
  answer: QuestionAnswer,
  keyPrefix = "q",
): string {
  const pairs = questions.map((item, index) => {
    const raw = answer[`${keyPrefix}${index}`];
    const values = Array.isArray(raw)
      ? raw.map(String)
      : raw === undefined || raw === null
        ? []
        : [String(raw)];
    const question = cleanQuoted(item.question.trim());
    const value = cleanQuoted(values.join(", "));
    return `"${question}"="${value}"`;
  });
  return `User has answered your questions: ${pairs.join(", ")}. You can now continue with the user's answers in mind.`;
}

export const questionPayload = z.object({
  questions: z
    .array(questionPromptSchema)
    .min(1)
    .max(6)
    .describe("Questions to show together on one card"),
});

export const questionTool = createTool({
  id: QUESTION_TOOL_ID,
  description:
    "Ask the user one or more structured questions and wait for answers. Use when clarifying requirements, offering choices, or asking the user to pick options or confirm a direction. Each call displays a new interactive card. Call this tool again for each follow-up after receiving answers, even for free text (options: []). Do not ask for a typed chat reply.",
  inputSchema: questionPayload,
  suspendSchema: questionPayload,
  resumeSchema: z.discriminatedUnion("answered", [
    z.object({ answered: z.literal(false) }),
    z.object({
      answered: z.literal(true),
      answer: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
    }),
  ]),
  execute: async ({ questions }, context) => {
    if (!context?.agent?.resumeData) {
      if (!context?.agent?.suspend) throw new Error("Question requires Mastra suspension");
      return context.agent.suspend({ questions });
    }
    if (!context.agent.resumeData.answered) throw new Error("The user dismissed this question");
    return formatQuestionAnswers(questions, context.agent.resumeData.answer);
  },
});
