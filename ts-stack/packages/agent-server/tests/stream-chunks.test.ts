import { describe, expect, test } from "bun:test";
import { normalizeMastraStreamChunk } from "../src/mastra/adapters/stream-chunks.ts";
import { extractOpenCodeToolResult } from "../src/opencode/events/parts.ts";

describe("normalizeMastraStreamChunk", () => {
  test("normalizes text, reasoning, tool lifecycle, sources, files, and errors", () => {
    expect(normalizeMastraStreamChunk({ type: "text-delta", payload: { text: "hello" } })).toEqual({
      kind: "text-delta",
      text: "hello",
    });
    expect(
      normalizeMastraStreamChunk({ type: "reasoning-delta", payload: { text: "think" } }),
    ).toEqual({ kind: "reasoning-delta", text: "think" });
    expect(
      normalizeMastraStreamChunk({
        type: "tool-call",
        payload: { toolCallId: "tc-1", toolName: "git.status", args: { workspacePath: "/tmp" } },
      }),
    ).toEqual({
      kind: "tool-call",
      toolCallId: "tc-1",
      toolName: "git.status",
      args: { workspacePath: "/tmp" },
    });
    expect(
      normalizeMastraStreamChunk({
        type: "tool-result",
        payload: { toolCallId: "tc-1", toolName: "git.status", result: { ok: false } },
      }),
    ).toMatchObject({ kind: "tool-result", toolCallId: "tc-1", failed: true });
    expect(
      normalizeMastraStreamChunk({
        type: "tool-call-resumed",
        runId: "run-1",
        payload: {
          toolCallId: "tc-1",
          toolName: "ask_user",
          kind: "suspension",
          args: { question: "Q" },
          suspendPayload: { question: "Q" },
        },
      }),
    ).toEqual({
      kind: "tool-resumed",
      runId: "run-1",
      toolCallId: "tc-1",
      toolName: "ask_user",
      resumeKind: "suspension",
      args: { question: "Q" },
      data: { question: "Q" },
    });
    expect(
      normalizeMastraStreamChunk({
        type: "tool-call-approval",
        runId: "run-fallback",
        payload: { toolCallId: "tc-2", toolName: "project_edit", args: { path: "a.ts" } },
      }),
    ).toEqual({
      kind: "tool-approval",
      approval: {
        runId: "run-fallback",
        toolCallId: "tc-2",
        toolName: "project_edit",
        args: { path: "a.ts" },
      },
    });
    expect(
      normalizeMastraStreamChunk({ type: "source", payload: { id: "s1", url: "https://x.test" } }),
    ).toEqual({ kind: "source", source: { id: "s1", url: "https://x.test" } });
    expect(
      normalizeMastraStreamChunk({ type: "file", payload: { mimeType: "image/png" } }),
    ).toEqual({ kind: "file", file: { mimeType: "image/png" } });
    expect(
      normalizeMastraStreamChunk({ type: "finish", payload: { stepResult: { reason: "stop" } } }),
    ).toEqual({ kind: "step-finish", finishReason: "stop" });
    expect(normalizeMastraStreamChunk({ type: "error", payload: { error: "boom" } })).toEqual({
      kind: "error",
      error: "boom",
    });
    expect(normalizeMastraStreamChunk({ type: "unknown-chunk", payload: {} })).toBeUndefined();
  });
});

describe("extractOpenCodeToolResult", () => {
  test("flattens content parts, file references, errors, and fallback output consistently", () => {
    expect(
      extractOpenCodeToolResult({
        content: [
          { type: "text", text: "line 1" },
          { type: "file", uri: "file:///a.ts" },
        ],
      }),
    ).toBe("line 1\n[file] file:///a.ts");
    expect(extractOpenCodeToolResult({ error: "boom" })).toBe("boom");
    expect(
      extractOpenCodeToolResult({
        error: { type: "tool.error", message: "boom" },
        structuredError: true,
      }),
    ).toEqual({ type: "tool.error", message: "boom" });
    expect(extractOpenCodeToolResult({ output: { ok: true } })).toEqual({ ok: true });
  });
});
