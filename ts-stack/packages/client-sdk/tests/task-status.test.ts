import { expect, test } from "bun:test";
import type { TranscriptEntry } from "../src/omni-transcript.ts";
import { taskStatus } from "../src/task-status.ts";

test("status respects session isolation and prefers pending user actions", () => {
  const entry: TranscriptEntry = {
    id: "msg",
    mode: "code",
    role: "assistant",
    streaming: true,
    content: "",
    diffs: [],
    createdAt: "",
    parts: [
      {
        kind: "tool",
        toolName: "project_structure",
        callId: "call",
        partId: "part",
        args: {},
        startedAt: "",
        status: "running",
      },
    ],
  };
  const state = {
    activeSession: { id: "one" },
    transcript: [entry],
    pendingTurns: 1,
    pendingApprovals: [{ sessionId: "two" }],
    pendingForms: [] as { sessionId: string }[],
  };
  expect(taskStatus(state)).toBe("分析代码结构 · 排队 1");
  state.pendingForms.push({ sessionId: "one" });
  expect(taskStatus(state)).toBe("等待回答 · 排队 1");
  state.pendingApprovals.push({ sessionId: "one" });
  expect(taskStatus(state)).toBe("等待审批 · 排队 1");
});
