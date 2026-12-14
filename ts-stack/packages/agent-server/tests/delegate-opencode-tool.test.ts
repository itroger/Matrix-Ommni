import { describe, expect, test } from "bun:test";
import type { Session } from "@matrix-agent/shared-types";
import type { ResolvedModel } from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../src/approval/gate.ts";
import type { CodingExecutor, CodingTask } from "../src/engines/coding-executor.ts";
import {
  buildDelegationInstruction,
  canDelegateToOpenCode,
  createDelegateOpenCodeTool,
  HEAVY_CODING_DELEGATION_CRITERIA,
  parseExplicitOpenCodeTask,
} from "../src/engines/delegate-opencode-tool.ts";
import { TurnDeadline } from "../src/engines/turn-deadline.ts";

const NOW = new Date().toISOString();

const session: Session = {
  id: "sess-delegate-1",
  mode: "code",
  title: "Delegation test",
  workspacePath: "/tmp/workspace",
  mastraThreadId: "thread-1",
  opencodeSessionId: null,
  modelTier: "cloud-fast",
  createdAt: NOW,
  updatedAt: NOW,
};

const resolvedModel: ResolvedModel = {
  provider: "deepseek",
  modelId: "deepseek/test",
  isLocal: false,
  model: {} as never,
};

describe("delegate_opencode tool & policy helpers", () => {
  test("parses explicit @opencode tasks only in code mode", () => {
    expect(parseExplicitOpenCodeTask("chat", "@opencode fix bug")).toBeUndefined();
    expect(parseExplicitOpenCodeTask("code", "fix bug")).toBeUndefined();
    expect(parseExplicitOpenCodeTask("code", "  @opencode   refactor module  ")).toBe(
      "refactor module",
    );
  });

  test("enforces OPENCODE_DELEGATION policy (off / manual / auto)", () => {
    expect(
      canDelegateToOpenCode({
        policy: "off",
        hasExecutor: true,
        hasCodeWorkspace: true,
        explicitTask: "refactor",
      }),
    ).toBe(false);
    expect(
      canDelegateToOpenCode({
        policy: "manual",
        hasExecutor: true,
        hasCodeWorkspace: true,
      }),
    ).toBe(false);
    expect(
      canDelegateToOpenCode({
        policy: "manual",
        hasExecutor: true,
        hasCodeWorkspace: true,
        explicitTask: "refactor",
      }),
    ).toBe(true);
    expect(
      canDelegateToOpenCode({
        policy: "auto",
        hasExecutor: true,
        hasCodeWorkspace: true,
      }),
    ).toBe(true);
    expect(buildDelegationInstruction({ canDelegate: false })).toContain("unavailable");
    expect(buildDelegationInstruction({ canDelegate: true, explicitTask: "x" })).toContain(
      "explicit request",
    );
    const autoInstruction = buildDelegationInstruction({ canDelegate: true });
    for (const criterion of HEAVY_CODING_DELEGATION_CRITERIA) {
      expect(autoInstruction).toContain(criterion);
    }
  });

  test("executes via CodingExecutor once per turn after approval", async () => {
    const executedTasks: CodingTask[] = [];
    const delegatedIds: string[] = [];
    const executor: CodingExecutor = {
      id: "opencode",
      available: async () => true,
      execute: async (task) => {
        executedTasks.push(task);
        return { ok: true, interrupted: false, text: "refactored", truncated: false };
      },
      cancel: async () => {},
    };
    const gate = {
      requireApproval: async () => ({ approved: true }),
    } as unknown as ApprovalGate;
    const deadline = new TurnDeadline(60_000);
    try {
      const tool = createDelegateOpenCodeTool({
        executor,
        approvalGate: gate,
        deadline,
        signal: deadline.signal,
        session,
        workspaceRoot: process.cwd(),
        platform: "cli",
        modelTier: "cloud-fast",
        resolvedModel,
        assistantMessageId: "msg-1",
        onDelegated: (id) => delegatedIds.push(id),
      });

      const first = await tool.execute!({ task: "refactor auth" }, {} as never);
      expect(first).toEqual({ ok: true, interrupted: false, text: "refactored", truncated: false });
      expect(executedTasks).toHaveLength(1);
      expect(executedTasks[0]!.prompt).toBe("refactor auth");
      expect(executedTasks[0]!.id).toBeTruthy();
      expect(delegatedIds).toEqual(["opencode"]);

      const second = await tool.execute!({ task: "second task" }, {} as never);
      expect(second).toEqual({ ok: false, error: "Already requested delegation this turn" });
    } finally {
      deadline.dispose();
    }
  });
});
