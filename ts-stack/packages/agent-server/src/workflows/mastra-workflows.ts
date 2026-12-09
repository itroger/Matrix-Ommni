import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { Mastra } from "@mastra/core";
import { createStep, createWorkflow, type Run } from "@mastra/core/workflows";
import { generateText } from "ai";
import { z } from "zod";
import type {
  CoreConfig,
  ModelRouter,
  PgVectorStore,
} from "@matrix-agent/core-infra";
import {
  assertPathInsideRoots,
  getAllowedWorkspaceRoots,
  isSensitiveFilePath,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";

export interface WorkflowDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  store: PgVectorStore;
  memoryEngine?: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  description: string;
  supportsSuspendResume: boolean;
}

/**
 * PostgreSQL-backed Mastra workflow snapshot storage enabling durable `suspend()` / `resume()`
 * across `agent-server` restarts without requiring an external storage adapter package.
 */
/** Max snapshots kept in the in-memory write-through cache (LRU evicted). */
const SNAPSHOT_CACHE_LIMIT = 128;
/** A suspended run entry older than this is evicted from `activeRuns`. */
const ACTIVE_RUN_TTL_MS = 24 * 60 * 60_000;

class PostgresWorkflowStorage {
  private readonly store: PgVectorStore;
  private readonly cache = new Map<string, unknown>();

  constructor(store: PgVectorStore) {
    this.store = store;
  }

  async init(): Promise<void> {
    await this.store.ensureOpsSchema().catch(() => {});
  }
  __setTelemetry(_telemetry: unknown): void {}
  __getTelemetry(): unknown { return undefined; }
  __setLogger(_logger: unknown): void {}

  private key(workflowName: string, runId: string) {
    return `${workflowName}:${runId}`;
  }

  /** LRU touch: re-insert moves the key to the back (most-recent) position. */
  private touchCache(key: string, value: unknown): void {
    this.cache.delete(key);
    this.cache.set(key, value);
    while (this.cache.size > SNAPSHOT_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  async persistWorkflowSnapshot(params: {
    workflowName: string;
    runId: string;
    snapshot: unknown;
  }): Promise<void> {
    this.touchCache(this.key(params.workflowName, params.runId), params.snapshot);
    await this.store.upsertWorkflowSnapshot(params.workflowName, params.runId, params.snapshot);
  }

  async loadWorkflowSnapshot(params: {
    workflowName: string;
    runId: string;
  }): Promise<unknown | null> {
    const key = this.key(params.workflowName, params.runId);
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.touchCache(key, cached);
      return cached;
    }
    const persisted = await this.store.loadWorkflowSnapshot(params.workflowName, params.runId);
    if (persisted !== null) {
      this.touchCache(key, persisted);
    }
    return persisted;
  }
}

/**
 * Hosts native Mastra vNext Workflows (`createWorkflow` + `createStep` + `suspend/resume`)
 * registered on a real `Mastra` instance.
 */
export class MatrixWorkflowEngine {
  private readonly deps: WorkflowDeps;
  private readonly mastra: Mastra;
  private readonly activeRuns = new Map<
    string,
    { workflowId: string; run: Run; createdAt: string; lastActiveAt: number }
  >();

  /**
   * Evicts entries that finished, or stayed suspended without any resume, past
   * the TTL. Suspended runs can always be rehydrated from the PostgreSQL
   * snapshot via `resumeWorkflow`, so dropping the in-memory handle is safe.
   */
  private sweepStaleActiveRuns(): void {
    const cutoff = Date.now() - ACTIVE_RUN_TTL_MS;
    for (const [runId, entry] of Array.from(this.activeRuns)) {
      if (entry.lastActiveAt < cutoff) this.activeRuns.delete(runId);
    }
  }

  constructor(deps: WorkflowDeps) {
    this.deps = deps;

    const dailyBriefing = this.createDailyBriefingWorkflow();
    const workspaceAudit = this.createWorkspaceAuditWorkflow();

    const snapshotStorage = new PostgresWorkflowStorage(deps.store);
    this.mastra = new Mastra({
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      storage: snapshotStorage as any,
      workflows: {
        "daily-briefing": dailyBriefing,
        "workspace-audit": workspaceAudit,
      },
    });
  }

  listWorkflows(): WorkflowSummary[] {
    return [
      {
        id: "daily-briefing",
        name: "每日晨报工作流",
        description:
          "并行采集今日日历、Apple Notes、Working Memory 与 Git 状态，生成结构化晨报，并挂起等待人工确认后写入 Apple Notes 与长期记忆。",
        supportsSuspendResume: true,
      },
      {
        id: "workspace-audit",
        name: "项目架构与健康度巡检",
        description:
          "采集目标项目目录的 Git 分支、近期提交、目录结构与 README，生成结构化架构与风险巡检报告并归档至 pgvector 记忆库。",
        supportsSuspendResume: false,
      },
    ];
  }

  async startWorkflow(
    workflowId: string,
    inputData: Record<string, unknown>,
  ): Promise<{
    runId: string;
    workflowId: string;
    status: string;
    result?: unknown;
    suspendedSteps?: unknown;
    suspendPayload?: unknown;
  }> {
    const wf = this.mastra.getWorkflow(workflowId as "daily-briefing" | "workspace-audit");
    this.sweepStaleActiveRuns();
    const run = await wf.createRun();
    this.activeRuns.set(run.runId, {
      workflowId,
      run,
      createdAt: new Date().toISOString(),
      lastActiveAt: Date.now(),
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let output: any;
    try {
      output = await run.start({ inputData: inputData as any });
    } catch (err) {
      this.activeRuns.delete(run.runId);
      throw err;
    }
    const suspendedStepId = Array.isArray(output?.suspended?.[0])
      ? output.suspended[0][0]
      : undefined;
    const suspendPayload = suspendedStepId
      ? output?.steps?.[suspendedStepId]?.suspendPayload
      : undefined;

    if (output?.status !== "suspended") {
      this.activeRuns.delete(run.runId);
    }

    return {
      runId: run.runId,
      workflowId,
      status: String(output?.status ?? "unknown"),
      result: output?.result,
      suspendedSteps: output?.suspended,
      suspendPayload,
    };
  }

  async resumeWorkflow(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<{
    runId: string;
    workflowId: string;
    status: string;
    result?: unknown;
  }> {
    this.sweepStaleActiveRuns();
    let run = this.activeRuns.get(runId)?.run;
    if (!run) {
      // Rehydrate suspended workflow run from PostgreSQL snapshot after server restart
      const wf = this.mastra.getWorkflow(workflowId as "daily-briefing" | "workspace-audit");
      const snapshot = await this.deps.store.loadWorkflowSnapshot(workflowId, runId);
      if (!snapshot) {
        throw new Error(`Active workflow run "${runId}" not found for "${workflowId}"`);
      }
      run = await wf.createRun({ runId });
      this.activeRuns.set(runId, {
        workflowId,
        run,
        createdAt: new Date().toISOString(),
        lastActiveAt: Date.now(),
      });
    } else {
      const entry = this.activeRuns.get(runId)!;
      entry.lastActiveAt = Date.now();
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let output: any;
    try {
      output = await run.resume({
        step: stepId,
        resumeData: resumeData as any,
      });
    } catch (err) {
      this.activeRuns.delete(runId);
      throw err;
    }

    if (output?.status !== "suspended") {
      this.activeRuns.delete(runId);
    }

    return {
      runId,
      workflowId,
      status: String(output?.status ?? "unknown"),
      result: output?.result,
    };
  }

  // ---------------------------------------------------------------------------
  // Workflow 1: Daily Briefing (Parallel Gather -> Draft -> Suspend/Resume Save)
  // ---------------------------------------------------------------------------

  /**
   * Resolves a workflow `workspacePath` against OMNI_WORKSPACE_ROOTS. Workflows
   * read directory listings / READMEs / git state, so an unvalidated path would
   * bypass the same boundary the workspace browser and RAG ingestion enforce.
   * An explicitly supplied path outside the roots fails the run; the configured
   * default workspace falls back to the first allowed root when it lives
   * outside (mirroring core-routes.ts behaviour).
   */
  private resolveWorkflowWorkspace(rawPath: string | undefined): string {
    const allowedRoots = getAllowedWorkspaceRoots(this.deps.config);
    const resolved = resolveWorkspacePathInsideRoots(
      allowedRoots,
      (rawPath ?? "").trim() || this.deps.config.OPENCODE_DEFAULT_WORKSPACE,
    );
    if (resolved) return resolved;
    if (!rawPath?.trim()) return allowedRoots[0]!;
    throw new Error(`Workspace path is outside allowed workspace roots: ${rawPath}`);
  }

  private createDailyBriefingWorkflow() {
    const gatherContextStep = createStep({
      id: "gather-context",
      description: "Parallel gather macOS Calendar, Notes, Working Memory, and Git status",
      inputSchema: z.object({
        modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("local"),
        workspacePath: z.string().optional(),
      }),
      outputSchema: z.object({
        modelTier: z.string(),
        calendarSummary: z.string(),
        notesSummary: z.string(),
        workingMemory: z.string(),
        gitSummary: z.string(),
      }),
      execute: async ({ inputData }) => {
        const ws = this.resolveWorkflowWorkspace(inputData.workspacePath);
        const [calRes, notesRes, workingMemory, gitRes] = await Promise.all([
          this.deps.mcpHub.invokeTool("apple.calendar.today", {}).catch((e) => ({ error: String(e) })),
          this.deps.mcpHub.invokeTool("apple.notes.list", { limit: 6 }).catch((e) => ({ error: String(e) })),
          this.deps.memoryEngine
            ? this.deps.memoryEngine.getWorkingMemory().catch(() => "")
            : this.deps.store.getWorkingMemory().catch(() => ""),
          this.deps.mcpHub.invokeTool("git.status", { workspacePath: ws }).catch((e) => ({ error: String(e) })),
        ]);

        return {
          modelTier: inputData.modelTier,
          calendarSummary: JSON.stringify(calRes).slice(0, 2000),
          notesSummary: JSON.stringify(notesRes).slice(0, 2000),
          workingMemory: workingMemory.slice(0, 2000),
          gitSummary: JSON.stringify(gitRes).slice(0, 1500),
        };
      },
    });

    const draftBriefingStep = createStep({
      id: "draft-briefing",
      description: "Synthesize structured Markdown daily briefing with configured LLM",
      inputSchema: z.object({
        modelTier: z.string(),
        calendarSummary: z.string(),
        notesSummary: z.string(),
        workingMemory: z.string(),
        gitSummary: z.string(),
      }),
      outputSchema: z.object({
        suggestedTitle: z.string(),
        briefingMarkdown: z.string(),
      }),
      execute: async ({ inputData }) => {
        const resolved = this.deps.modelRouter.resolve(
          inputData.modelTier as ModelTier,
          "chat",
        );
        const today = new Date().toISOString().slice(0, 10);
        const suggestedTitle = `Matrix 每日晨报 (${today})`;

        const prompt = [
          `请为我生成一份简洁、可执行的中文每日晨报（日期：${today}），使用清晰 Markdown 分节（今日重点、日程安排、项目进展、待办建议）。`,
          inputData.workingMemory ? `用户画像：\n${inputData.workingMemory}` : "",
          `今日日历数据：\n${inputData.calendarSummary}`,
          `最近 Apple Notes：\n${inputData.notesSummary}`,
          `工作区 Git 状态：\n${inputData.gitSummary}`,
        ]
          .filter(Boolean)
          .join("\n\n");

        const text = await this.deps.modelRouter.executeWithGuard(
          resolved,
          "mastra:workflow:daily-briefing",
          async () => {
            const res = await generateText({
              model: resolved.model,
              prompt,
              maxOutputTokens: 2048,
            });
            return res.text.trim();
          },
        );

        return {
          suggestedTitle,
          briefingMarkdown: text || `# ${suggestedTitle}\n\n暂无待办事项。`,
        };
      },
    });

    const saveToNotesStep = createStep({
      id: "save-to-notes",
      description: "Suspend for human approval before saving briefing to Apple Notes & pgvector",
      inputSchema: z.object({
        suggestedTitle: z.string(),
        briefingMarkdown: z.string(),
      }),
      outputSchema: z.object({
        savedToNotes: z.boolean(),
        savedToMemory: z.boolean(),
        title: z.string(),
        briefingMarkdown: z.string(),
      }),
      suspendSchema: z.object({
        message: z.string(),
        suggestedTitle: z.string(),
        briefingPreview: z.string(),
      }),
      resumeSchema: z.object({
        approved: z.boolean(),
        customTitle: z.string().optional(),
      }),
      execute: async ({ inputData, resumeData, suspend }) => {
        if (resumeData === undefined) {
          await suspend({
            message: "晨报已生成，是否确认写入 Apple Notes 并归档到长期记忆？",
            suggestedTitle: inputData.suggestedTitle,
            briefingPreview: inputData.briefingMarkdown,
          });
          return {
            savedToNotes: false,
            savedToMemory: false,
            title: inputData.suggestedTitle,
            briefingMarkdown: inputData.briefingMarkdown,
          };
        }

        const approved = Boolean(resumeData?.approved);
        const finalTitle = resumeData?.customTitle?.trim() || inputData.suggestedTitle;
        let savedToNotes = false;
        let savedToMemory = false;

        if (approved) {
          try {
            await this.deps.mcpHub.invokeTool("apple.notes.create", {
              title: finalTitle,
              body: inputData.briefingMarkdown,
            });
            savedToNotes = true;
          } catch {
            savedToNotes = false;
          }

          const savePromise = this.deps.memoryEngine
            ? this.deps.memoryEngine.saveContextNote({
                sourceMode: "chat",
                kind: "summary",
                content: `${finalTitle}\n${inputData.briefingMarkdown.slice(0, 1200)}`,
                importance: 0.75,
                metadata: { workflow: "daily-briefing" },
              })
            : this.deps.store.saveMemory({
                sourceMode: "chat",
                kind: "summary",
                content: `${finalTitle}\n${inputData.briefingMarkdown.slice(0, 1200)}`,
                importance: 0.75,
                metadata: { workflow: "daily-briefing" },
              });
          await savePromise
            .then(() => {
              savedToMemory = true;
            })
            .catch(() => {});
        }

        return {
          savedToNotes,
          savedToMemory,
          title: finalTitle,
          briefingMarkdown: inputData.briefingMarkdown,
        };
      },
    });

    return createWorkflow({
      id: "daily-briefing",
      description: "Generate a daily briefing from Calendar, Notes, Working Memory, and Git with approval gate",
      inputSchema: z.object({
        modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("local"),
        workspacePath: z.string().optional(),
      }),
      outputSchema: z.object({
        savedToNotes: z.boolean(),
        savedToMemory: z.boolean(),
        title: z.string(),
        briefingMarkdown: z.string(),
      }),
    })
      .then(gatherContextStep)
      .then(draftBriefingStep)
      .then(saveToNotesStep)
      .commit();
  }

  // ---------------------------------------------------------------------------
  // Workflow 2: Workspace Audit (Inspect Repo -> Generate Architecture Audit)
  // ---------------------------------------------------------------------------

  private createWorkspaceAuditWorkflow() {
    const inspectRepoStep = createStep({
      id: "inspect-repo",
      description: "Inspect repository directory layout, git status, and README",
      inputSchema: z.object({
        workspacePath: z.string().optional(),
        modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("cloud-fast"),
      }),
      outputSchema: z.object({
        workspacePath: z.string(),
        modelTier: z.string(),
        topLevelEntries: z.array(z.string()),
        gitStatus: z.string(),
        readmeExcerpt: z.string(),
      }),
      execute: async ({ inputData }) => {
        const ws = this.resolveWorkflowWorkspace(inputData.workspacePath);
        const topLevelEntries = existsSync(ws)
          ? readdirSync(ws).filter((n) => !n.startsWith(".") && n !== "node_modules").slice(0, 40)
          : [];
        const readmePath = resolve(ws, "README.md");
        let readmeExcerpt = "";
        if (existsSync(readmePath)) {
          const allowedRoots = getAllowedWorkspaceRoots(this.deps.config);
          try {
            assertPathInsideRoots(allowedRoots, readmePath);
            const realReadme = realpathSync(readmePath);
            if (!isSensitiveFilePath(readmePath) && !isSensitiveFilePath(realReadme)) {
              readmeExcerpt = readFileSync(realReadme, "utf8").slice(0, 3000);
            }
          } catch {
            // Symlink escaping allowed roots or unreadable README: skip safely.
          }
        }
        const gitRes = await this.deps.mcpHub
          .invokeTool("git.status", { workspacePath: ws })
          .catch((e) => ({ error: String(e) }));

        return {
          workspacePath: ws,
          modelTier: inputData.modelTier,
          topLevelEntries,
          gitStatus: JSON.stringify(gitRes).slice(0, 1500),
          readmeExcerpt,
        };
      },
    });

    const generateAuditStep = createStep({
      id: "generate-audit-report",
      description: "Generate structured architecture & workspace health audit report",
      inputSchema: z.object({
        workspacePath: z.string(),
        modelTier: z.string(),
        topLevelEntries: z.array(z.string()),
        gitStatus: z.string(),
        readmeExcerpt: z.string(),
      }),
      outputSchema: z.object({
        workspacePath: z.string(),
        reportMarkdown: z.string(),
      }),
      execute: async ({ inputData }) => {
        const resolved = this.deps.modelRouter.resolve(
          inputData.modelTier as ModelTier,
          "code",
        );

        const reportMarkdown = await this.deps.modelRouter.executeWithGuard(
          resolved,
          "mastra:workflow:workspace-audit",
          async () => {
            const res = await generateText({
              model: resolved.model,
              prompt: [
                `请针对项目目录 ${inputData.workspacePath} 输出一份精炼的项目架构与健康度巡检报告（中文 Markdown，包含：模块结构评价、当前 Git 变更状态、潜在风险与下一步建议）。`,
                `顶层目录：${inputData.topLevelEntries.join(", ")}`,
                `Git 状态：${inputData.gitStatus}`,
                inputData.readmeExcerpt ? `README 摘录：\n${inputData.readmeExcerpt}` : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
              maxOutputTokens: 2048,
            });
            return res.text.trim();
          },
        );

        const saveAuditPromise = this.deps.memoryEngine
          ? this.deps.memoryEngine.saveContextNote({
              sourceMode: "code",
              kind: "code_context",
              content: `Workspace Audit (${inputData.workspacePath}):\n${reportMarkdown.slice(0, 1200)}`,
              importance: 0.7,
              metadata: { workflow: "workspace-audit", workspacePath: inputData.workspacePath },
            })
          : this.deps.store.saveMemory({
              sourceMode: "code",
              kind: "code_context",
              content: `Workspace Audit (${inputData.workspacePath}):\n${reportMarkdown.slice(0, 1200)}`,
              importance: 0.7,
              metadata: { workflow: "workspace-audit", workspacePath: inputData.workspacePath },
            });
        await saveAuditPromise.catch(() => {});

        return {
          workspacePath: inputData.workspacePath,
          reportMarkdown,
        };
      },
    });

    return createWorkflow({
      id: "workspace-audit",
      description: "Inspect repository structure & git state and produce an architecture audit",
      inputSchema: z.object({
        workspacePath: z.string().optional(),
        modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("cloud-fast"),
      }),
      outputSchema: z.object({
        workspacePath: z.string(),
        reportMarkdown: z.string(),
      }),
    })
      .then(inspectRepoStep)
      .then(generateAuditStep)
      .commit();
  }
}
