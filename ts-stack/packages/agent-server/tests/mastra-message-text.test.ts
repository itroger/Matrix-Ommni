import { describe, expect, test } from "bun:test";
import type { MastraDBMessage, MastraMessageV1 } from "@mastra/core/agent/message-list";
import { extractMastraMessageText } from "../src/mastra/adapters/message-adapter.ts";
import {
  extractMastraMessageText as extractMemoryMessageText,
  mapMastraMessageToRecallHit,
} from "../src/mastra/memory/memory-mappers.ts";
import { extractGuardrailMessageText } from "../src/mastra/processors/guardrail-processors.ts";
import { MatrixGuardrailsEngine } from "../src/mastra/processors/mastra-guardrails.ts";

const CREATED_AT = new Date("2024-01-01T00:00:00.000Z");

function makeDbMessage(options: {
  id?: string;
  role?: MastraDBMessage["role"];
  content: unknown;
}): MastraDBMessage {
  return {
    id: options.id ?? "message-1",
    role: options.role ?? "assistant",
    createdAt: CREATED_AT,
    content: options.content as MastraDBMessage["content"],
  };
}

function makeV1Message(
  content: MastraMessageV1["content"],
  role: MastraMessageV1["role"] = "user",
): MastraMessageV1 {
  return {
    id: "message-v1",
    role,
    type: "text",
    createdAt: CREATED_AT,
    content,
  };
}

describe("Mastra message text extraction", () => {
  test("string content preserves raw whitespace, CJK and emoji for both consumers", () => {
    const text = "  第一行 🚀\n第二行  \n";
    const message = makeDbMessage({ role: "user", content: text });

    expect(extractMemoryMessageText(message)).toBe(text);
    expect(extractGuardrailMessageText(message)).toBe(text);
    expect(extractMastraMessageText(message, "guardrail")).toBe(text);

    const whitespace = makeDbMessage({ role: "user", content: "   \n\t" });
    expect(extractMemoryMessageText(whitespace)).toBe("   \n\t");
    expect(extractGuardrailMessageText(whitespace)).toBe("   \n\t");

    const empty = makeDbMessage({ role: "assistant", content: "" });
    expect(extractMemoryMessageText(empty)).toBe("");
    expect(extractGuardrailMessageText(empty)).toBe("");
  });

  test("v2 parts keep memory newline/trim and guardrail concatenation/whitespace semantics", () => {
    const message = makeDbMessage({
      role: "assistant",
      content: {
        format: 2,
        parts: [
          { type: "text", text: " 第一段 🚀 " },
          {
            type: "reasoning",
            reasoning: "隐藏推理",
            details: [{ type: "text", text: "隐藏推理" }],
          },
          { type: "text", text: "第二段\n结尾" },
          { type: "text", text: "   " },
        ],
      },
    });

    expect(extractMemoryMessageText(message)).toBe("第一段 🚀 \n第二段\n结尾");
    expect(extractGuardrailMessageText(message)).toBe(" 第一段 🚀 第二段\n结尾   ");
  });

  test("empty and whitespace-only text parts preserve each consumer's contract", () => {
    const message = makeDbMessage({
      content: {
        format: 2,
        parts: [{ type: "text", text: "" }, { type: "text", text: "   " }, { type: "text" }],
      },
    });

    expect(extractMemoryMessageText(message)).toBe("");
    expect(extractGuardrailMessageText(message)).toBe("   ");
  });

  test("content.content precedence and empty/whitespace fallback match original semantics", () => {
    const both = makeDbMessage({
      content: {
        format: 2,
        content: "旧字段文本",
        parts: [{ type: "text", text: "parts 文本" }],
      },
    });
    expect(extractMemoryMessageText(both)).toBe("旧字段文本");
    expect(extractGuardrailMessageText(both)).toBe("旧字段文本");

    const whitespaceContent = makeDbMessage({
      content: {
        format: 2,
        content: "   ",
        parts: [{ type: "text", text: " fallback 文本 " }],
      },
    });
    expect(extractMemoryMessageText(whitespaceContent)).toBe("fallback 文本");
    expect(extractGuardrailMessageText(whitespaceContent)).toBe("   ");

    const emptyContent = makeDbMessage({
      content: {
        format: 2,
        content: "",
        parts: [{ type: "text", text: "fallback 文本" }],
      },
    });
    expect(extractMemoryMessageText(emptyContent)).toBe("fallback 文本");
    expect(extractGuardrailMessageText(emptyContent)).toBe("");

    const contentOnly = makeDbMessage({
      content: {
        format: 2,
        parts: [],
        content: "只有 content 字段",
      },
    });
    expect(extractMemoryMessageText(contentOnly)).toBe("只有 content 字段");
    expect(extractGuardrailMessageText(contentOnly)).toBe("只有 content 字段");
  });

  test("reasoning, tool calls/results, files and images never enter visible text", () => {
    const mixed = makeDbMessage({
      content: {
        format: 2,
        parts: [
          {
            type: "reasoning",
            reasoning: "不能用",
            details: [{ type: "text", text: "不能用" }],
          },
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call-1",
              toolName: "shell",
              args: { command: "echo secret" },
              state: "result",
              result: "tool result secret",
            },
          },
          {
            type: "file",
            url: "data:text/plain;base64,aGk=",
            mediaType: "text/plain",
          },
          {
            type: "image",
            image: "data:image/png;base64,AA==",
            mimeType: "image/png",
          },
          { type: "text", text: "可见文本" },
        ],
      },
    });

    expect(extractMemoryMessageText(mixed)).toBe("可见文本");
    expect(extractGuardrailMessageText(mixed)).toBe("可见文本");

    const toolCallOnly = makeDbMessage({
      content: {
        format: 2,
        parts: [
          {
            type: "tool-invocation",
            toolInvocation: {
              toolCallId: "call-2",
              toolName: "read",
              args: { path: ".env" },
              state: "call",
            },
          },
        ],
      },
    });
    expect(extractMemoryMessageText(toolCallOnly)).toBe("");
    expect(extractGuardrailMessageText(toolCallOnly)).toBe("");

    const toolMessage = makeV1Message("tool output secret", "tool");
    expect(extractMemoryMessageText(toolMessage)).toBe("");
    expect(extractGuardrailMessageText(toolMessage)).toBe("");
  });

  test("hidden system and signal messages are excluded", () => {
    const systemParts = makeDbMessage({
      role: "system",
      content: { format: 2, parts: [{ type: "text", text: "secret system prompt" }] },
    });
    expect(extractMemoryMessageText(systemParts)).toBe("");
    expect(extractGuardrailMessageText(systemParts)).toBe("");

    const systemString = makeDbMessage({ role: "system", content: "secret system prompt" });
    expect(extractMemoryMessageText(systemString)).toBe("");
    expect(extractGuardrailMessageText(systemString)).toBe("");

    const signal = makeDbMessage({
      role: "signal",
      content: { format: 2, parts: [{ type: "text", text: "signal payload" }] },
    });
    expect(extractMemoryMessageText(signal)).toBe("");
    expect(extractGuardrailMessageText(signal)).toBe("");
  });

  test("historical V1 arrays and formatless content objects remain readable", () => {
    const legacyArray = makeV1Message([
      { type: "text", text: " legacy 文本 " },
      { type: "reasoning", text: "hidden" },
    ]);
    expect(extractMemoryMessageText(legacyArray)).toBe("legacy 文本");
    expect(extractGuardrailMessageText(legacyArray)).toBe(" legacy 文本 ");

    const formatlessParts = makeDbMessage({
      content: { parts: [{ type: "text", text: "no format 文本" }] },
    });
    expect(extractMemoryMessageText(formatlessParts)).toBe("no format 文本");
    expect(extractGuardrailMessageText(formatlessParts)).toBe("no format 文本");
  });

  test("memory recall mapper uses memory text projection", () => {
    const message = {
      ...makeDbMessage({
        role: "user",
        content: {
          format: 2,
          parts: [
            { type: "text", text: " 第一条 🚀 " },
            { type: "reasoning", reasoning: "hidden", details: [] },
            { type: "text", text: "第二条" },
          ],
          metadata: { matrixKind: "decision" },
        },
      }),
      threadId: "thread-1",
    } as MastraDBMessage;

    const hit = mapMastraMessageToRecallHit(message);
    expect(hit.content).toBe("第一条 🚀 \n第二条");
    expect(hit.kind).toBe("decision");
    expect(hit.threadId).toBe("thread-1");
  });

  test("guardrail dry-run returns redacted text with Unicode and whitespace intact", async () => {
    const guardrails = new MatrixGuardrailsEngine({
      config: {
        GUARDRAILS_ENABLED: true,
        GUARDRAILS_UNICODE_NORMALIZE: false,
        GUARDRAILS_INPUT_REGEX_STRATEGY: "redact",
        GUARDRAILS_REGEX_PRESETS: ["secrets"],
      },
    });
    const fakeKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234567890";
    const result = await guardrails.checkText({
      phase: "input",
      text: `  第一行 🚀 ${fakeKey}\n第二行  `,
    });

    expect(result.allowed).toBe(true);
    expect(result.modified).toBe(true);
    expect(result.transformedText).not.toContain(fakeKey);
    expect(result.transformedText.startsWith("  第一行 🚀 ")).toBe(true);
    expect(result.transformedText.endsWith("\n第二行  ")).toBe(true);
  });
});
