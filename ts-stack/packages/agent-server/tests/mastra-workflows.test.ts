import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import { MockLanguageModelV4 } from "ai/test";
import { registerMatrixWorkflows } from "../src/mastra/workflows/register.ts";
import { resumeMastraWorkflow, startMastraWorkflow } from "../src/mastra/workflows/shared.ts";

const tempDirs: string[] = [];
const activeRuntimes: Array<{ stop: () => Promise<void> }> = [];

function createTempWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "matrix-wf-test-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "README.md"), "# Matrix Test Workspace\n\nArchitecture overview.");
  mkdirSync(join(dir, "packages"));
  writeFileSync(join(dir, "packages", "package.json"), '{"name":"pkg"}');
  mkdirSync(join(dir, "apple"));
  writeFileSync(join(dir, "apple", "Package.swift"), "// swift-tools-version:5.9");
  mkdirSync(join(dir, "infra"));
  writeFileSync(join(dir, "infra", "Dockerfile"), "FROM oven/bun:1");
  return dir;
}

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    await activeRuntimes.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function createHarness(options?: {
  workspaceRoot?: string;
  llmResponses?: string[];
  gitDirty?: boolean;
  storage?: InMemoryStore;
}) {
  const ws = options?.workspaceRoot ?? createTempWorkspace();
  const responses = options?.llmResponses ?? [
    "# Matrix 每日晨报\n\n## 今日重点\n- 完成 Mastra 工作流引擎升级\n- 接入 watch/stream 实时状态订阅\n",
  ];
  let callIndex = 0;

  const mockModel = new MockLanguageModelV4({
    doGenerate: async () => {
      const text = responses[Math.min(callIndex, responses.length - 1)]!;
      callIndex += 1;
      return {
        content: [{ type: "text", text }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 20, text: 20, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });

  const savedMemories: Array<Record<string, unknown>> = [];
  const createdNotes: Array<Record<string, unknown>> = [];
  const resolvedTiers: string[] = [];

  // Memory persistence goes through @mastra/memory (MatrixMemoryEngine);
  // the legacy MatrixPostgresStore memory track no longer exists.
  const memoryEngine = {
    resourceId: "workflow-test-user",
    memory: {
      getWorkingMemory: async () => "用户偏好：注重架构清晰与端到端测试。",
    },
    saveContextNote: async (entry: Record<string, unknown>) => {
      savedMemories.push(entry);
      return { id: `mem-${savedMemories.length}`, threadId: "matrix-working-memory-anchor" };
    },
    recallSemantic: async (query: string) => [
      { id: "hit-1", content: `关于 ${query} 的历史架构决策与测试记录` },
    ],
  };

  const mcpHub = {
    invokeTool: async (name: string, args: Record<string, unknown>) => {
      if (name === "apple.calendar.today") {
        return { events: [{ title: "架构评审", start: "10:00" }] };
      }
      if (name === "apple.notes.list") {
        return { notes: [{ title: "Mastra 规划" }] };
      }
      if (name === "apple.notes.create") {
        createdNotes.push(args);
        return { created: true, title: args.title };
      }
      if (name === "git.status") {
        return options?.gitDirty
          ? { branch: "main", modified: ["src/workflows/mastra-workflows.ts"] }
          : { branch: "main", clean: true };
      }
      return {};
    },
  };

  const modelRouter = {
    resolve: (tier: string) => {
      resolvedTiers.push(tier);
      return {
        tier,
        provider: "mock",
        modelId: "mock-model",
        model: mockModel,
      };
    },
    executeWithGuard: async (_resolved: unknown, _op: string, fn: () => Promise<string>) => fn(),
  };

  const config = {
    OPENCODE_DEFAULT_WORKSPACE: ws,
    OMNI_WORKSPACE_ROOTS: [ws],
  };

  const mastra = new Mastra({
    storage: options?.storage ?? new InMemoryStore({ id: "workflow-test-store" }),
  });
  registerMatrixWorkflows({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    config: config as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    modelRouter: modelRouter as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    store: {} as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    memoryEngine: memoryEngine as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mcpHub: mcpHub as any,
    mastra,
  });

  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await mastra.stopWorkers().catch(() => {});
  };
  const runtime = {
    mastra,
    stop,
    startWorkflow: (workflowId: string, inputData: Record<string, unknown>) =>
      startMastraWorkflow(mastra, workflowId, inputData),
    resumeWorkflow: (
      workflowId: string,
      runId: string,
      stepId: string,
      resumeData: Record<string, unknown>,
    ) => resumeMastraWorkflow(mastra, workflowId, runId, stepId, resumeData),
    ws,
    savedMemories,
    createdNotes,
    resolvedTiers,
    getLlmCallCount: () => callIndex,
  };
  activeRuntimes.push(runtime);
  await mastra.startWorkers();
  return runtime;
}

describe("native Mastra Workflows registered by registerMatrixWorkflows — control flow & streaming", () => {
  test("registers built-in workflows and sub-workflows directly on Mastra evented engine", async () => {
    const { mastra } = await createHarness();
    const ids = Object.keys(mastra.listWorkflows());
    expect(ids).toContain("daily-briefing");
    expect(ids).toContain("workspace-audit");
    expect(ids).toContain("iterative-research");
    expect(ids).toContain("context-collector");
    expect(ids).toContain("memory-archive");
    for (const id of ids) {
      expect(mastra.getWorkflow(id).engineType).toBe("evented");
    }
  });

  test("daily-briefing executes nested parallel collector, dountil loop, suspend/resume, and branch to archive sub-workflow", async () => {
    // 1st LLM response is intentionally short (fails quality gate) so .dountil() loops a 2nd time
    const { startWorkflow, resumeWorkflow, savedMemories, createdNotes, getLlmCallCount } =
      await createHarness({
        llmResponses: [
          "太短",
          "# Matrix 每日晨报\n\n## 今日重点\n- 完成 Mastra 工作流控制流升级与测试\n## 待办建议\n- 检查 CI 与契约同步",
        ],
      });

    const started = await startWorkflow("daily-briefing", {
      modelTier: "local",
      maxIterations: 3,
    });

    expect(started.status).toBe("suspended");
    expect(started.suspendedSteps?.[0]?.[0]).toBe("approval-gate");
    expect(started.suspendPayload?.suggestedTitle).toBeString();
    expect(getLlmCallCount()).toBe(2); // .dountil() ran twice!

    // Resume with approval -> branches into nested memory-archive sub-workflow
    const resumed = await resumeWorkflow("daily-briefing", started.runId, "approval-gate", {
      approved: true,
      customTitle: "自定义晨报标题",
    });

    expect(resumed.status).toBe("success");
    expect(resumed.result).toMatchObject({
      savedToNotes: true,
      savedToMemory: true,
      title: "自定义晨报标题",
      iterations: 2,
      approved: true,
    });
    expect(createdNotes).toHaveLength(1);
    expect(savedMemories).toHaveLength(1);
  });

  test("daily-briefing preview-only branch skips Apple Notes & memory archiving when rejected", async () => {
    const { startWorkflow, resumeWorkflow, savedMemories, createdNotes } = await createHarness();
    const started = await startWorkflow("daily-briefing", { modelTier: "local" });
    expect(started.status).toBe("suspended");

    const resumed = await resumeWorkflow("daily-briefing", started.runId, "approval-gate", {
      approved: false,
    });

    expect(resumed.status).toBe("success");
    expect(resumed.result).toMatchObject({
      savedToNotes: false,
      savedToMemory: false,
      approved: false,
    });
    expect(createdNotes).toHaveLength(0);
    expect(savedMemories).toHaveLength(0);
  });

  test("rehydrates and resumes a suspended workflow run from shared Mastra storage across engine instances", async () => {
    const sharedStorage = new InMemoryStore({ id: "shared-wf-rehydrate-store" });
    const first = await createHarness({ storage: sharedStorage });

    const started = await first.startWorkflow("daily-briefing", { modelTier: "local" });
    expect(started.status).toBe("suspended");
    await first.stop();

    // Simulate a server restart with a brand-new engine sharing the same Mastra storage
    const restarted = await createHarness({ storage: sharedStorage, workspaceRoot: first.ws });

    const resumed = await restarted.resumeWorkflow(
      "daily-briefing",
      started.runId,
      "approval-gate",
      { approved: true, customTitle: "重启后恢复的晨报" },
    );
    expect(resumed.status).toBe("success");
    expect(resumed.result).toMatchObject({
      savedToNotes: true,
      savedToMemory: true,
      title: "重启后恢复的晨报",
      approved: true,
    });
  });

  test("workspace-audit runs parallel scanners, foreach module inspection, deep/quick branch, and nested archive", async () => {
    const { startWorkflow, ws, savedMemories, resolvedTiers } = await createHarness({
      gitDirty: true,
      llmResponses: [
        "# 深度架构巡检报告\n\n- packages (package.json)\n- apple (Package.swift)\n- infra (Dockerfile)",
        "# 快速健康摘要\n\n目录结构清晰。",
      ],
    });

    // Auto mode with dirty git + 3 modules selects "deep" branch;
    // omitting modelTier must default to local.
    const deepOutcome = await startWorkflow("workspace-audit", {
      workspacePath: ws,
      auditMode: "auto",
    });

    expect(deepOutcome.status).toBe("success");
    expect(deepOutcome.result).toMatchObject({
      workspacePath: ws,
      auditMode: "deep",
      savedToMemory: true,
    });
    expect(savedMemories).toHaveLength(1);

    // Explicit quick mode selects "quick" branch
    const quickOutcome = await startWorkflow("workspace-audit", {
      workspacePath: ws,
      auditMode: "quick",
    });

    expect(quickOutcome.status).toBe("success");
    expect(quickOutcome.result).toMatchObject({
      workspacePath: ws,
      auditMode: "quick",
      savedToMemory: true,
    });
    expect(resolvedTiers).toEqual(["local", "local"]);
  });

  test("iterative-research runs foreach evidence retrieval, dowhile refinement loop, and conditional archive branch", async () => {
    const { startWorkflow, savedMemories, resolvedTiers, getLlmCallCount } = await createHarness({
      llmResponses: [
        "草稿过短", // iteration 1: needsRefinement = true -> .dowhile() continues
        "# Mastra 迭代研究报告\n\n## 核心结论\n- 通过 foreach 并发收集了多条记忆证据，并经 dowhile 循环优化了研报结构、风险分析与下一步可执行行动建议。",
      ],
    });

    const outcome = await startWorkflow("iterative-research", {
      topic: "Mastra 工作流编排",
      queries: ["Mastra workflow", "SSE streaming"],
      maxIterations: 3,
      saveToMemory: true,
    });

    expect(outcome.status).toBe("success");
    expect(getLlmCallCount()).toBe(2);
    expect(outcome.result).toMatchObject({
      topic: "Mastra 工作流编排",
      iterations: 2,
      findingsCount: 2,
      savedToMemory: true,
    });
    expect(savedMemories).toHaveLength(1);

    // saveToMemory=false routes to skip-research-archive branch
    const noSave = await startWorkflow("iterative-research", {
      queries: ["quick check"],
      saveToMemory: false,
    });
    expect(noSave.status).toBe("success");
    expect(noSave.result).toMatchObject({
      topic: "Matrix-Agent 架构与近期工作进展",
      savedToMemory: false,
    });
    expect(savedMemories).toHaveLength(1);
    // Omitting modelTier must default to local, never implicit cloud inference.
    expect(resolvedTiers.length).toBeGreaterThan(0);
    expect(resolvedTiers.every((tier) => tier === "local")).toBe(true);
  });

  test("native Mastra run.stream(), run.resumeStream(), and workflow.listWorkflowRuns() work end-to-end", async () => {
    const { mastra } = await createHarness();
    const wf = mastra.getWorkflow("daily-briefing");
    const run = await wf.createRun();

    const startStream = run.stream({ inputData: { modelTier: "local" }, closeOnSuspend: true });
    const startTypes: string[] = [];
    for await (const evt of startStream.fullStream) {
      startTypes.push(evt.type);
    }
    const startOutcome = await startStream.result;
    expect(startOutcome.status).toBe("suspended");
    expect(startTypes).toContain("workflow-start");
    expect(startTypes).toContain("workflow-step-start");
    expect(startTypes).toContain("workflow-step-suspended");

    const resumeStream = run.resumeStream({
      step: "approval-gate",
      resumeData: { approved: true },
    });
    const resumeTypes: string[] = [];
    for await (const evt of resumeStream.fullStream) {
      resumeTypes.push(evt.type);
    }
    const resumeOutcome = await resumeStream.result;
    expect(resumeOutcome.status).toBe("success");
    expect(resumeTypes).toContain("workflow-finish");

    const persisted = await wf.listWorkflowRuns({ perPage: 10, page: 0 });
    expect(persisted.runs.some((r) => r.runId === run.runId)).toBe(true);
  });
});
