import { describe, expect, test } from "bun:test";
import type { TranscriptPart } from "../src/generated/contracts.ts";
import { groupTranscriptForRender, summarizeActivity } from "../src/transcript-groups.ts";

const reasoning = (partId: string, text: string): TranscriptPart => ({
  kind: "reasoning",
  partId,
  text,
});

const tool = (
  callId: string,
  status: "running" | "success" | "error",
  overrides: Partial<Extract<TranscriptPart, { kind: "tool" }>> = {},
): TranscriptPart => ({
  kind: "tool",
  partId: callId,
  callId,
  toolName: "read",
  args: {},
  status,
  startedAt: "2026-12-04T10:00:00.000Z",
  ...overrides,
});

const text = (partId: string, value: string): TranscriptPart => ({
  kind: "text",
  partId,
  text: value,
});

describe("groupTranscriptForRender", () => {
  test("folds reasoning and tools into one activity while keeping text visible", () => {
    const groups = groupTranscriptForRender([
      reasoning("r1", "inspect"),
      tool("t1", "success"),
      tool("t2", "success"),
      text("x1", "final answer"),
    ]);

    expect(groups.map((group) => group.kind)).toEqual(["activity", "text"]);
    const activity = groups[0];
    expect(activity?.kind).toBe("activity");
    if (activity?.kind === "activity") {
      expect(activity.parts).toHaveLength(3);
      expect(activity.parts.map((part) => part.kind)).toEqual([
        "reasoning",
        "tool",
        "tool",
      ]);
    }
    expect(groups[1]?.kind).toBe("text");
  });

  test("keeps pre-tool conversational text outside the fold", () => {
    const groups = groupTranscriptForRender([
      text("x1", "here is the plan"),
      tool("t1", "success"),
      text("x2", "done"),
    ]);

    expect(groups.map((group) => group.kind)).toEqual(["text", "activity", "text"]);
  });

  test("merges adjacent reasoning parts and splits activities on text", () => {
    const groups = groupTranscriptForRender([
      reasoning("r1", "first"),
      reasoning("r2", "second"),
      tool("t1", "success"),
      text("x1", "answer"),
      tool("t2", "success"),
    ]);

    expect(groups.map((group) => group.kind)).toEqual(["activity", "text", "activity"]);
    const first = groups[0];
    if (first?.kind === "activity") {
      expect(first.parts[0]?.kind).toBe("reasoning");
      expect(first.parts[0]?.text).toBe("first\n\nsecond");
      expect(first.parts).toHaveLength(2);
    }
  });

  test("empty input produces no groups", () => {
    expect(groupTranscriptForRender([])).toEqual([]);
  });
});

describe("summarizeActivity", () => {
  test("counts tools/thoughts and reports running, error and duration", () => {
    const summary = summarizeActivity([
      reasoning("r1", "plan"),
      tool("t1", "success", {
        startedAt: "2026-12-04T10:00:00.000Z",
        completedAt: "2026-12-04T10:00:01.000Z",
      }),
      tool("t2", "error", {
        startedAt: "2026-12-04T10:00:02.000Z",
        completedAt: "2026-12-04T10:00:03.500Z",
      }),
    ]);

    expect(summary.toolCount).toBe(2);
    expect(summary.reasoningCount).toBe(1);
    expect(summary.hasError).toBe(true);
    expect(summary.running).toBe(false);
    expect(summary.startedAtMs).toBe(Date.parse("2026-12-04T10:00:00.000Z"));
    expect(summary.completedAtMs).toBe(Date.parse("2026-12-04T10:00:03.500Z"));
  });

  test("marks a running tool", () => {
    const summary = summarizeActivity([tool("t1", "running")]);
    expect(summary.running).toBe(true);
    expect(summary.hasError).toBe(false);
  });
});

describe("groupTranscriptForRender standalone tools", () => {
  test("lifts matching tool parts out of activity folds", () => {
    const tool = (callId: string, toolName: string) => ({
      kind: "tool" as const,
      partId: callId,
      callId,
      toolName,
      args: {},
      status: "success" as const,
      startedAt: "2026-01-01T00:00:00Z",
    });
    const groups = groupTranscriptForRender(
      [tool("a", "read"), tool("b", "todowrite"), tool("c", "grep")],
      { isStandalone: (p) => p.toolName === "todowrite" },
    );
    expect(groups.map((g) => g.kind)).toEqual(["activity", "standalone", "activity"]);
  });
});
