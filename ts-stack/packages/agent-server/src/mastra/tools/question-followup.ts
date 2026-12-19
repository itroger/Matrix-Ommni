import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { QUESTION_TOOL_ID, questionPayload } from "./question-tool.ts";

// Some local models end a resumed step with a choice list despite having the
// question tool. Recover only direct requests for input, never arbitrary lists.
export function followupPayload(text: string) {
  if (/```|~~~/.test(text)) return;
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const item = /^(?:\d{1,2}[.、)）]|[A-H][.、)）]|[-+*](?=\s))\s*(.+)$/;
  const start = lines.findIndex((line) => item.test(line));
  const intro = lines.slice(0, start < 0 ? lines.length : start).join("\n");
  const direct =
    /请(?:从.{0,40})?(?:选择|选出|挑选|告诉我|提供|输入|回复)|(?:你|您)更?(?:想|希望|倾向|喜欢|偏好|打算|会选|选择)[^。！？\n]{0,100}[？?]|(?:你|您)可以直接告诉我|(?:你|您)的.{1,20}(?:是什么|是多少|是哪些)[？?]|which .{0,60}(?:prefer|choose|like)|please (?:choose|select|tell me|provide)/i;
  const tail = lines.at(-1) ?? "";
  if (!intro || !(direct.test(intro) || (!item.test(tail) && direct.test(tail)))) return;
  const options = [];
  if (start >= 0) {
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]!;
      const value = item.exec(line)?.[1]?.trim();
      if (!value) {
        if (i === lines.length - 1 && /^(?:你可以|请|您可以|please |you can )/i.test(line))
          continue;
        return;
      }
      const parts = /^(\*\*.+?\*\*|[^：:]+?)\s*[：:]\s*(.+)$/.exec(value);
      options.push({ label: parts?.[1] ?? value, description: parts?.[2] ?? "" });
    }
    if (options.length < 2 || new Set(options.map((o) => o.label)).size !== options.length) return;
  } else if (!/[?？]\**$/.test(intro) || !direct.test(tail)) return;
  const result = questionPayload.safeParse({
    questions: [
      { question: intro, options, multiple: /可多选|select all that apply/i.test(intro) },
    ],
  });
  return result.success ? result.data : undefined;
}

// Normalize at the provider boundary so Mastra owns validation, suspension,
// tool results and history. Remove when resumed models reliably emit calls.
export function withQuestionFollowups(
  model: LanguageModelV4,
  onProgress: () => void,
): LanguageModelV4 {
  return wrapLanguageModel({
    model,
    middleware: {
      wrapStream: async ({ params, doStream }) => {
        const result = await doStream();
        const last = params.prompt.at(-1);
        if (
          last?.role !== "tool" ||
          !last.content.some(
            (part) =>
              part.type === "tool-result" &&
              part.toolName === QUESTION_TOOL_ID &&
              !part.output.type.startsWith("error") &&
              JSON.stringify(part.output).includes("User has answered your questions:"),
          ) ||
          !params.tools?.some((tool) => tool.name === QUESTION_TOOL_ID) ||
          (params.toolChoice && params.toolChoice.type !== "auto")
        )
          return result;

        const pending: LanguageModelV4StreamPart[] = [];
        let text = "";
        let passthrough = false;
        function drain(controller: TransformStreamDefaultController<LanguageModelV4StreamPart>) {
          for (const part of pending) controller.enqueue(part);
          pending.length = 0;
          passthrough = true;
        }
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
              transform(part, controller) {
                if (!passthrough) {
                  if (
                    part.type === "text-start" ||
                    part.type === "text-end" ||
                    part.type === "text-delta"
                  ) {
                    pending.push(part);
                    if (part.type === "text-delta") {
                      onProgress();
                      text += part.delta;
                    }
                    if (
                      text.length > 4096 ||
                      pending.length > 4096 ||
                      (text.length > 1000 &&
                        !/\n\s*(?:\d+[.、)）]|[A-H][.、)）]|[-+*]\s)/.test(text))
                    )
                      drain(controller);
                    return;
                  }
                  if (part.type === "finish" && part.finishReason.unified === "stop") {
                    const payload = followupPayload(text);
                    if (payload) {
                      pending.length = 0;
                      controller.enqueue({
                        type: "tool-call",
                        toolName: QUESTION_TOOL_ID,
                        toolCallId: crypto.randomUUID(),
                        input: JSON.stringify(payload),
                      });
                      controller.enqueue({
                        ...part,
                        finishReason: { unified: "tool-calls", raw: part.finishReason.raw },
                      });
                      return;
                    }
                  }
                  if (
                    pending.length ||
                    part.type === "tool-call" ||
                    part.type === "tool-input-start" ||
                    part.type === "error"
                  )
                    drain(controller);
                }
                controller.enqueue(part);
              },
              flush: drain,
            }),
          ),
        };
      },
    },
  });
}
