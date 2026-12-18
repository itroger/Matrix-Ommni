import { describe, expect, test } from "bun:test";
import type { ResolvedModel } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../src/approval/gate.ts";
import type {
  CodingCommandTask,
  CodingExecutor,
  CodingSkillTask,
  CodingTask,
} from "../src/engines/coding-executor.ts";
import {
  buildDelegationInstruction,
  canDelegateToOpenCode,
  createDelegateOpenCodeTool,
  createOpenCodeTools,
  DELEGATE_OPENCODE_TOOL_ID,
  HEAVY_CODING_DELEGATION_CRITERIA,
  OPENCODE_COMMAND_TOOL_ID,
  OPENCODE_SKILL_TOOL_ID,
  parseExplicitOpenCodeTask,
} from "../src/engines/delegate-opencode-tool.ts";
import { OPENCODE_SESSION_LIFECYCLE_POLICY } from "../src/engines/opencode-session-lifecycle.ts";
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
    expect(autoInstruction).toContain("intent understanding");
    expect(autoInstruction).toContain("alternative coding engine");
    expect(autoInstruction).toContain("Lightweight per-turn limits");
  });

  test("unavailable OpenCode instructions state capability limits without building a substitute engine", () => {
    const unavailable = buildDelegationInstruction({
      canDelegate: false,
      policy: "auto",
      executorAvailable: false,
    });
    expect(unavailable).toContain("OpenCode is unavailable");
    expect(unavailable).toContain("bounded lightweight single-file edits");
    expect(unavailable).toContain("do not build or simulate an alternative coding engine");
    expect(unavailable).toContain("3 modified files");

    const disabled = buildDelegationInstruction({
      canDelegate: false,
      policy: "off",
      executorAvailable: false,
    });
    expect(disabled).toContain("delegation is disabled");
    expect(disabled).toContain("alternative coding engine");

    const manual = buildDelegationInstruction({
      canDelegate: false,
      policy: "manual",
      executorAvailable: true,
    });
    expect(manual).toContain("explicit @opencode");
    expect(manual).toContain("replacement coding engine");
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

  test("createOpenCodeTools wraps command & skill tools with shared per-turn guard and ephemeral lifecycle policy", async () => {
    const commandTasks: CodingCommandTask[] = [];
    const skillTasks: CodingSkillTask[] = [];
    const executor: CodingExecutor = {
      id: "opencode",
      available: async () => true,
      execute: async () => ({ ok: true, interrupted: false, text: "task ok", truncated: false }),
      executeCommand: async (task) => {
        commandTasks.push(task);
        return {
          ok: true,
          interrupted: false,
          text: `cmd:${task.name}:${task.text}`,
          truncated: false,
        };
      },
      executeSkill: async (task) => {
        skillTasks.push(task);
        return { ok: true, interrupted: false, text: `skill:${task.skillId}`, truncated: false };
      },
      cancel: async () => {},
    };
    const gate = {
      requireApproval: async () => ({ approved: true }),
    } as unknown as ApprovalGate;

    expect(OPENCODE_SESSION_LIFECYCLE_POLICY.ephemeralToolEntries).toContain(
      OPENCODE_COMMAND_TOOL_ID,
    );
    expect(OPENCODE_SESSION_LIFECYCLE_POLICY.ephemeralToolEntries).toContain(
      OPENCODE_SKILL_TOOL_ID,
    );

    const deadline1 = new TurnDeadline(60_000);
    try {
      const tools = createOpenCodeTools({
        executor,
        approvalGate: gate,
        deadline: deadline1,
        signal: deadline1.signal,
        session,
        workspaceRoot: process.cwd(),
        platform: "cli",
        modelTier: "cloud-fast",
        resolvedModel,
        assistantMessageId: "msg-cmd",
      });
      expect(Object.keys(tools).sort()).toEqual([
        DELEGATE_OPENCODE_TOOL_ID,
        OPENCODE_COMMAND_TOOL_ID,
        OPENCODE_SKILL_TOOL_ID,
      ]);

      const cmdRes = await tools[OPENCODE_COMMAND_TOOL_ID]!.execute!(
        { name: "/review", text: "src/index.ts" },
        {} as never,
      );
      expect(cmdRes).toEqual({
        ok: true,
        interrupted: false,
        text: "cmd:review:src/index.ts",
        truncated: false,
      });
      expect(commandTasks).toHaveLength(1);
      expect(commandTasks[0]!.name).toBe("review");

      // Shared turn guard prevents a second OpenCode execution via skill in the same turn.
      const blockedSkill = await tools[OPENCODE_SKILL_TOOL_ID]!.execute!(
        { skillId: "tdd" },
        {} as never,
      );
      expect(blockedSkill).toEqual({ ok: false, error: "Already requested delegation this turn" });
      expect(skillTasks).toHaveLength(0);
    } finally {
      deadline1.dispose();
    }

    const deadline2 = new TurnDeadline(60_000);
    try {
      const tools = createOpenCodeTools({
        executor,
        approvalGate: gate,
        deadline: deadline2,
        signal: deadline2.signal,
        session,
        workspaceRoot: process.cwd(),
        platform: "cli",
        modelTier: "cloud-fast",
        resolvedModel,
        assistantMessageId: "msg-skill",
      });
      const skillRes = await tools[OPENCODE_SKILL_TOOL_ID]!.execute!(
        { skillId: "tdd" },
        {} as never,
      );
      expect(skillRes).toEqual({
        ok: true,
        interrupted: false,
        text: "skill:tdd",
        truncated: false,
      });
      expect(skillTasks).toHaveLength(1);
    } finally {
      deadline2.dispose();
    }

    // Explicit @opencode task mode exposes only delegate_opencode.
    const deadline3 = new TurnDeadline(60_000);
    try {
      const explicitTools = createOpenCodeTools({
        executor,
        approvalGate: gate,
        deadline: deadline3,
        signal: deadline3.signal,
        session,
        workspaceRoot: process.cwd(),
        platform: "cli",
        modelTier: "cloud-fast",
        resolvedModel,
        assistantMessageId: "msg-explicit",
        explicitTask: "refactor auth",
      });
      expect(Object.keys(explicitTools)).toEqual([DELEGATE_OPENCODE_TOOL_ID]);
    } finally {
      deadline3.dispose();
    }
  });
});
