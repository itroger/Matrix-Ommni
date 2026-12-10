import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { InMemoryStore } from "@mastra/core/storage";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { MockLanguageModelV2 } from "ai/test";
import { Hono } from "hono";
import { z } from "zod";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import {
  MatrixWorkflowEngine,
  type WorkflowStreamEventEnvelope,
} from "../src/workflows/mastra-workflows.ts";

const tempDirs: string[] = [];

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createHarness(options?: {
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

  const mockModel = new MockLanguageModelV2({
    doGenerate: async () => {
      const text = responses[Math.min(callIndex, responses.length - 1)]!;
      callIndex += 1;
      return {
        content: [{ type: "text", text }],
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        warnings: [],
      };
    },
  });

  const savedMemories: Array<Record<string, unknown>> = [];
  const createdNotes: Array<Record<string, unknown>> = [];

  // Memory persistence goes through @mastra/memory (MatrixMemoryEngine);
  // the legacy PgVectorStore memory track no longer exists.
  const memoryEngine = {
    getStorage: () => undefined,
    getWorkingMemory: async () => "用户偏好：注重架构清晰与端到端测试。",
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
    resolve: () => ({
      tier: "local",
      provider: "mock",
      modelId: "mock-model",
      model: mockModel,
    }),
    executeWithGuard: async (_resolved: unknown, _op: string, fn: () => Promise<string>) => fn(),
  };

  const config = {
    OPENCODE_DEFAULT_WORKSPACE: ws,
    OMNI_WORKSPACE_ROOTS: [ws],
  };

  const engine = new MatrixWorkflowEngine({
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
    storage: options?.storage,
  });

  return {
    engine,
    ws,
    savedMemories,
    createdNotes,
    getLlmCallCount: () => callIndex,
  };
}

describe("MatrixWorkflowEngine — dynamic registry, control flow & streaming", () => {
  test("lists built-in workflows with controlFlow metadata and supports dynamic registration", async () => {
    const { engine } = createHarness();

    const publicList = engine.listWorkflows();
    const ids = publicList.map((w) => w.id);
    expect(ids).toContain("daily-briefing");
    expect(ids).toContain("workspace-audit");
    expect(ids).toContain("iterative-research");
    // Sub-workflows hidden by default
    expect(ids).not.toContain("context-collector");
    expect(ids).not.toContain("memory-archive");

    const allList = engine.listWorkflows({ includeSubWorkflows: true });
    expect(allList.map((w) => w.id)).toContain("context-collector");
    expect(allList.map((w) => w.id)).toContain("memory-archive");

    // Register a custom dynamic workflow at runtime
    const echoStep = createStep({
      id: "echo",
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
      execute: async ({ inputData }) => ({ echoed: `ECHO:${inputData.text}` }),
    });
    const customWf = createWorkflow({
      id: "custom-echo",
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.object({ echoed: z.string() }),
    })
      .then(echoStep)
      .commit();

    engine.registerWorkflow({
      id: "custom-echo",
      name: "自定义回显工作流",
      description: "动态注册测试工作流",
      supportsSuspendResume: false,
      controlFlow: ["map"],
      workflow: customWf,
    });

    expect(engine.hasWorkflow("custom-echo")).toBe(true);
    const outcome = await engine.startWorkflow("custom-echo", { text: "hello" });
    expect(outcome.status).toBe("success");
    expect(outcome.result).toEqual({ echoed: "ECHO:hello" });

    expect(engine.unregisterWorkflow("custom-echo")).toBe(true);
    expect(engine.hasWorkflow("custom-echo")).toBe(false);
  });

  test("daily-briefing executes nested parallel collector, dountil loop, suspend/resume, and branch to archive sub-workflow", async () => {
    // 1st LLM response is intentionally short (fails quality gate) so .dountil() loops a 2nd time
    const { engine, savedMemories, createdNotes, getLlmCallCount } = createHarness({
      llmResponses: [
        "太短",
        "# Matrix 每日晨报\n\n## 今日重点\n- 完成 Mastra 工作流控制流升级与测试\n## 待办建议\n- 检查 CI 与契约同步",
      ],
    });

    const started = await engine.startWorkflow("daily-briefing", {
      modelTier: "local",
      maxIterations: 3,
    });

    expect(started.status).toBe("suspended");
    expect(started.suspendedSteps?.[0]?.[0]).toBe("save-to-notes");
    expect(started.suspendPayload?.suggestedTitle).toBeString();
    expect(getLlmCallCount()).toBe(2); // .dountil() ran twice!

    // Resume with approval -> branches into nested memory-archive sub-workflow
    const resumed = await engine.resumeWorkflow(
      "daily-briefing",
      started.runId,
      "save-to-notes",
      { approved: true, customTitle: "自定义晨报标题" },
    );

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
    const { engine, savedMemories, createdNotes } = createHarness();
    const started = await engine.startWorkflow("daily-briefing", { modelTier: "local" });
    expect(started.status).toBe("suspended");

    const resumed = await engine.resumeWorkflow(
      "daily-briefing",
      started.runId,
      "save-to-notes",
      { approved: false },
    );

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
    const first = createHarness({ storage: sharedStorage });

    const started = await first.engine.startWorkflow("daily-briefing", { modelTier: "local" });
    expect(started.status).toBe("suspended");

    // Simulate a server restart with a brand-new engine sharing the same Mastra storage
    const restarted = createHarness({ storage: sharedStorage, workspaceRoot: first.ws });
    expect(restarted.engine.getRunState(started.runId)).toBeNull();

    const resumed = await restarted.engine.resumeWorkflow(
      "daily-briefing",
      started.runId,
      "save-to-notes",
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
    const { engine, ws, savedMemories } = createHarness({
      gitDirty: true,
      llmResponses: [
        "# 深度架构巡检报告\n\n- packages (package.json)\n- apple (Package.swift)\n- infra (Dockerfile)",
        "# 快速健康摘要\n\n目录结构清晰。",
      ],
    });

    // Auto mode with dirty git + 3 modules selects "deep" branch
    const deepOutcome = await engine.startWorkflow("workspace-audit", {
      workspacePath: ws,
      modelTier: "cloud-fast",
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
    const quickOutcome = await engine.startWorkflow("workspace-audit", {
      workspacePath: ws,
      modelTier: "cloud-fast",
      auditMode: "quick",
    });

    expect(quickOutcome.status).toBe("success");
    expect(quickOutcome.result).toMatchObject({
      workspacePath: ws,
      auditMode: "quick",
      savedToMemory: true,
    });
  });

  test("iterative-research runs foreach evidence retrieval, dowhile refinement loop, and conditional archive branch", async () => {
    const { engine, savedMemories, getLlmCallCount } = createHarness({
      llmResponses: [
        "草稿过短", // iteration 1: needsRefinement = true -> .dowhile() continues
        "# Mastra 迭代研究报告\n\n## 核心结论\n- 通过 foreach 并发收集了多条记忆证据，并经 dowhile 循环优化了研报结构、风险分析与下一步可执行行动建议。",
      ],
    });

    const outcome = await engine.startWorkflow("iterative-research", {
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
    const noSave = await engine.startWorkflow("iterative-research", {
      topic: "无需归档测试",
      queries: ["quick check"],
      saveToMemory: false,
    });
    expect(noSave.status).toBe("success");
    expect(noSave.result).toMatchObject({ savedToMemory: false });
    expect(savedMemories).toHaveLength(1);
  });

  test("startWorkflowStream, resumeWorkflowStream, and watchWorkflowRun emit real-time workflow status events", async () => {
    const { engine } = createHarness();

    const handle = await engine.startWorkflowStream("daily-briefing", {
      modelTier: "local",
    });
    const streamedEvents: WorkflowStreamEventEnvelope[] = [];
    for await (const evt of handle.stream) {
      streamedEvents.push(evt);
    }
    const startOutcome = await handle.result;
    expect(startOutcome.status).toBe("suspended");
    expect(streamedEvents.some((e) => e.type === "workflow-start")).toBe(true);
    expect(streamedEvents.some((e) => e.type === "workflow-step-start")).toBe(true);
    expect(streamedEvents.some((e) => e.type === "workflow-step-suspended")).toBe(true);

    // Late watcher receives replayed events + live events during resumeStream
    const watchedEvents: WorkflowStreamEventEnvelope[] = [];
    const unwatch = engine.watchWorkflowRun(handle.runId, (evt) => {
      watchedEvents.push(evt);
    });
    expect(watchedEvents.length).toBeGreaterThan(0);

    const resumeHandle = await engine.resumeWorkflowStream(
      "daily-briefing",
      handle.runId,
      "save-to-notes",
      { approved: true },
    );
    const resumedEvents: WorkflowStreamEventEnvelope[] = [];
    for await (const evt of resumeHandle.stream) {
      resumedEvents.push(evt);
    }
    const resumeOutcome = await resumeHandle.result;
    unwatch();

    expect(resumeOutcome.status).toBe("success");
    expect(resumedEvents.some((e) => e.type === "workflow-finish")).toBe(true);
    expect(watchedEvents.some((e) => e.type === "workflow-finish")).toBe(true);

    const state = engine.getRunState(handle.runId);
    expect(state?.status).toBe("success");
    expect(state?.eventCount).toBeGreaterThan(0);
  });

  test("REST route GET /api/mastra/matrix/workflows/runs exposes the global run registry", async () => {
    const { engine } = createHarness();
    const app = new Hono();
    registerMastraRoutes(app, "/api/mastra/matrix", {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      store: {} as any,
      workflowEngine: engine,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ragEngine: {} as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      networkEngine: {} as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      evalsEngine: {} as any,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    });

    // Workflow listing, /stream, /resume-stream, and /watch are covered
    // natively by @mastra/hono at /api/mastra/workflows/*; the Matrix routes
    // were deleted. The engine-level streaming semantics remain covered by
    // the startWorkflowStream/resumeWorkflowStream/watchWorkflowRun test above.

    // Start a stream run directly through the engine, then find it in the
    // global run registry via REST.
    const handle = await engine.startWorkflowStream("daily-briefing", {
      modelTier: "local",
    });
    for await (const _evt of handle.stream) {
      // drain until suspension
    }
    const outcome = await handle.result;
    expect(outcome.status).toBe("suspended");

    const runsRes = await app.request("/api/mastra/matrix/workflows/runs");
    expect(runsRes.status).toBe(200);
    const runsJson = (await runsRes.json()) as { runs: Array<{ runId: string; status: string }> };
    expect(runsJson.runs.some((r) => r.runId === handle.runId)).toBe(true);
  });
});
