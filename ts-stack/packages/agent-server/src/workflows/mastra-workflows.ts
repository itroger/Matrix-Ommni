import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { createTypedRequestContext } from "../mastra/context/turn-context.ts";
import { InMemoryStore, type MastraCompositeStore } from "@mastra/core/storage";
import type { PostgresStore } from "@mastra/pg";
import {
  createStep,
  createWorkflow,
  type AnyWorkflow,
} from "@mastra/core/workflows";
import { z } from "zod";
import type {
  CoreConfig,
  ModelRouter,
  MatrixPostgresStore,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import {
  assertPathInsideRoots,
  getAllowedWorkspaceRoots,
  isSensitiveFilePath,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import {
  createMatrixMastraStorage,
  type MatrixMemoryEngine,
} from "../memory/mastra-memory.ts";

export interface WorkflowDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  store: MatrixPostgresStore;
  memoryEngine?: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  /** Optional shared Mastra runtime (e.g. unified hub for Mastra Studio / @mastra/hono). */
  mastra?: Mastra;
  /** Optional Mastra storage adapter when running standalone without a shared `mastra` instance. */
  storage?: MastraCompositeStore | PostgresStore;
}

export interface WorkflowRunOutcome {
  runId: string;
  workflowId: string;
  status: string;
  result?: unknown;
  suspendedSteps?: string[][];
  suspendPayload?: Record<string, unknown>;
  error?: string;
}

const ArchiveInputSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  saveToNotes: z.boolean().default(false),
  saveToMemory: z.boolean().default(true),
  sourceMode: z.enum(["chat", "code"]).default("chat"),
  kind: z.enum(["summary", "code_context"]).default("summary"),
  workflowTag: z.string().default("workflow"),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
type ArchiveInput = z.infer<typeof ArchiveInputSchema>;

const ArchiveOutputSchema = z.object({
  savedToNotes: z.boolean(),
  savedToMemory: z.boolean(),
  title: z.string(),
  markdown: z.string(),
});

/**
 * Registers Matrix business workflows (`daily-briefing`, `workspace-audit`,
 * `iterative-research`) and reusable sub-workflows (`context-collector`,
 * `memory-archive`) directly on the unified `Mastra` instance.
 *
 * Listing, streaming, watching, and run persistence are handled natively by
 * Mastra (`mastra.getWorkflow()`, `run.stream()`, `run.resumeStream()`,
 * `workflow.listWorkflowRuns()`, and `@mastra/hono` `/api/mastra/workflows/*`).
 */
export class MatrixWorkflowEngine {
  private readonly deps: WorkflowDeps;
  private readonly mastra: Mastra;
  private readonly workflowStepAgent: Agent;

  constructor(deps: WorkflowDeps) {
    this.deps = deps;

    if (deps.mastra) {
      this.mastra = deps.mastra;
    } else {
      const storage =
        deps.storage ??
        deps.memoryEngine?.getStorage() ??
        (deps.config.DATABASE_URL
          ? createMatrixMastraStorage(deps.config)
          : new InMemoryStore({ id: "matrix-workflow-storage" }));
      this.mastra = new Mastra({ storage });
    }

    // Native Mastra Agent used by workflow steps so LLM calls inherit Mastra
    // telemetry, tracing, and RequestContext instead of calling raw generateText().
    this.workflowStepAgent = new Agent({
      id: "matrix-workflow-step-agent",
      name: "Matrix Workflow Step Agent",
      instructions: "You are a concise, structured workflow synthesis assistant.",
      model: ({ requestContext }) => {
        const ctxModel = requestContext?.get("resolvedModel") as ResolvedModel | undefined;
        return (ctxModel ?? this.deps.modelRouter.resolve("local", "chat")).model as any;
      },
    });
    this.workflowStepAgent.__registerMastra(this.mastra);

    const contextCollectorSubWorkflow = this.createContextCollectorSubWorkflow();
    const memoryArchiveSubWorkflow = this.createMemoryArchiveSubWorkflow();

    this.mastra.addWorkflow(contextCollectorSubWorkflow, "context-collector");
    this.mastra.addWorkflow(memoryArchiveSubWorkflow, "memory-archive");
    this.mastra.addWorkflow(
      this.createDailyBriefingWorkflow(contextCollectorSubWorkflow, memoryArchiveSubWorkflow),
      "daily-briefing",
    );
    this.mastra.addWorkflow(
      this.createWorkspaceAuditWorkflow(memoryArchiveSubWorkflow),
      "workspace-audit",
    );
    this.mastra.addWorkflow(
      this.createIterativeResearchWorkflow(memoryArchiveSubWorkflow),
      "iterative-research",
    );
  }

  getMastra(): Mastra {
    return this.mastra;
  }

  getWorkflow(workflowId: string): AnyWorkflow {
    return this.mastra.getWorkflow(workflowId);
  }

  private async generateWorkflowText(
    resolved: ResolvedModel,
    prompt: string,
    maxOutputTokens: number,
  ): Promise<string> {
    const requestContext = createTypedRequestContext({ resolvedModel: resolved });
    const res = await this.workflowStepAgent.generate(prompt, {
      requestContext,
      modelSettings: { maxOutputTokens },
    });
    return (res.text ?? "").trim();
  }

  private extractRunOutcome(
    workflowId: string,
    runId: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    output: any,
  ): WorkflowRunOutcome {
    const suspendedSteps: string[][] | undefined = Array.isArray(output?.suspended)
      ? output.suspended
      : undefined;
    const suspendedStepId = Array.isArray(suspendedSteps?.[0])
      ? suspendedSteps[0][0]
      : undefined;
    const suspendPayload = suspendedStepId
      ? (output?.steps?.[suspendedStepId]?.suspendPayload as Record<string, unknown> | undefined)
      : undefined;

    const status = String(output?.status ?? "unknown");
    const error =
      status === "failed"
        ? output?.error instanceof Error
          ? output.error.message
          : typeof output?.error === "string"
            ? output.error
            : undefined
        : undefined;

    return {
      runId,
      workflowId,
      status,
      result: output?.result,
      suspendedSteps,
      suspendPayload,
      error,
    };
  }

  async startWorkflow(
    workflowId: string,
    inputData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    const wf = this.mastra.getWorkflow(workflowId);
    const run = await wf.createRun();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const output = await run.start({ inputData: inputData as any });
    return this.extractRunOutcome(workflowId, run.runId, output);
  }

  async resumeWorkflow(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    const wf = this.mastra.getWorkflow(workflowId);
    const run = await wf.createRun({ runId });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const output = await run.resume({ step: stepId, resumeData: resumeData as any });
    return this.extractRunOutcome(workflowId, runId, output);
  }

  // ---------------------------------------------------------------------------
  // Workspace Boundary Helper
  // ---------------------------------------------------------------------------

  /**
   * Resolves a workflow `workspacePath` against OMNI_WORKSPACE_ROOTS. Workflows
   * read directory listings / READMEs / git state, so an unvalidated path would
   * bypass the same boundary the workspace browser and RAG ingestion enforce.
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

  // ---------------------------------------------------------------------------
  // Reusable Sub-Workflow 1: Context Collector (.parallel + .map)
  // ---------------------------------------------------------------------------

  private createContextCollectorSubWorkflow() {
    const collectorInputSchema = z.object({
      modelTier: z.enum(["local", "cloud-fast"]).default("local"),
      workspacePath: z.string().optional(),
      maxIterations: z.number().int().min(1).max(4).optional(),
    });

    const collectorOutputSchema = z.object({
      modelTier: z.string(),
      workspacePath: z.string(),
      maxIterations: z.number().int(),
      calendarSummary: z.string(),
      notesSummary: z.string(),
      workingMemory: z.string(),
      gitSummary: z.string(),
    });

    const fetchCalendarStep = createStep({
      id: "collect-calendar",
      description: "Fetch today's macOS Calendar events",
      inputSchema: collectorInputSchema,
      outputSchema: z.object({ calendarSummary: z.string() }),
      execute: async () => {
        const res = await this.deps.mcpHub
          .invokeTool("apple.calendar.today", {})
          .catch((e) => ({ error: String(e) }));
        return { calendarSummary: JSON.stringify(res).slice(0, 2000) };
      },
    });

    const fetchNotesStep = createStep({
      id: "collect-notes",
      description: "Fetch recent Apple Notes",
      inputSchema: collectorInputSchema,
      outputSchema: z.object({ notesSummary: z.string() }),
      execute: async () => {
        const res = await this.deps.mcpHub
          .invokeTool("apple.notes.list", { limit: 6 })
          .catch((e) => ({ error: String(e) }));
        return { notesSummary: JSON.stringify(res).slice(0, 2000) };
      },
    });

    const fetchWorkingMemoryStep = createStep({
      id: "collect-working-memory",
      description: "Fetch user Working Memory profile",
      inputSchema: collectorInputSchema,
      outputSchema: z.object({ workingMemory: z.string() }),
      execute: async () => {
        const wm = this.deps.memoryEngine
          ? await this.deps.memoryEngine.getWorkingMemory().catch(() => "")
          : "";
        return { workingMemory: wm.slice(0, 2000) };
      },
    });

    const fetchGitStatusStep = createStep({
      id: "collect-git-status",
      description: "Fetch workspace Git status",
      inputSchema: collectorInputSchema,
      outputSchema: z.object({ workspacePath: z.string(), gitSummary: z.string() }),
      execute: async ({ inputData }) => {
        const ws = this.resolveWorkflowWorkspace(inputData.workspacePath);
        const res = await this.deps.mcpHub
          .invokeTool("git.status", { workspacePath: ws })
          .catch((e) => ({ error: String(e) }));
        return { workspacePath: ws, gitSummary: JSON.stringify(res).slice(0, 1500) };
      },
    });

    return createWorkflow({
      id: "context-collector",
      description: "Parallel context collector sub-workflow (Calendar, Notes, Working Memory, Git)",
      inputSchema: collectorInputSchema,
      outputSchema: collectorOutputSchema,
    })
      .parallel([fetchCalendarStep, fetchNotesStep, fetchWorkingMemoryStep, fetchGitStatusStep])
      .map(async ({ inputData, getInitData }) => {
        const init = getInitData<z.infer<typeof collectorInputSchema>>();
        return {
          modelTier: init?.modelTier ?? "local",
          workspacePath: inputData["collect-git-status"].workspacePath,
          maxIterations: init?.maxIterations ?? 2,
          calendarSummary: inputData["collect-calendar"].calendarSummary,
          notesSummary: inputData["collect-notes"].notesSummary,
          workingMemory: inputData["collect-working-memory"].workingMemory,
          gitSummary: inputData["collect-git-status"].gitSummary,
        };
      })
      .commit();
  }

  // ---------------------------------------------------------------------------
  // Reusable Sub-Workflow 2: Memory & Notes Archive (.branch + .map)
  // ---------------------------------------------------------------------------

  private createMemoryArchiveSubWorkflow() {
    const archiveNotesAndMemoryStep = createStep({
      id: "archive-notes-and-memory",
      description: "Persist document to both Apple Notes and long-term memory",
      inputSchema: ArchiveInputSchema,
      outputSchema: ArchiveOutputSchema,
      execute: async ({ inputData }) => {
        let savedToNotes = false;
        let savedToMemory = false;

        try {
          await this.deps.mcpHub.invokeTool("apple.notes.create", {
            title: inputData.title,
            body: inputData.markdown,
          });
          savedToNotes = true;
        } catch {
          savedToNotes = false;
        }

        if (inputData.saveToMemory) {
          savedToMemory = await this.persistToMemory(inputData);
        }

        return {
          savedToNotes,
          savedToMemory,
          title: inputData.title,
          markdown: inputData.markdown,
        };
      },
    });

    const archiveMemoryOnlyStep = createStep({
      id: "archive-memory-only",
      description: "Persist document to pgvector / @mastra/memory only",
      inputSchema: ArchiveInputSchema,
      outputSchema: ArchiveOutputSchema,
      execute: async ({ inputData }) => {
        const savedToMemory = await this.persistToMemory(inputData);
        return {
          savedToNotes: false,
          savedToMemory,
          title: inputData.title,
          markdown: inputData.markdown,
        };
      },
    });

    const archiveNoopStep = createStep({
      id: "archive-noop",
      description: "Skip external persistence",
      inputSchema: ArchiveInputSchema,
      outputSchema: ArchiveOutputSchema,
      execute: async ({ inputData }) => ({
        savedToNotes: false,
        savedToMemory: false,
        title: inputData.title,
        markdown: inputData.markdown,
      }),
    });

    return createWorkflow({
      id: "memory-archive",
      description: "Conditional multi-target archive sub-workflow (Apple Notes / Long-term Memory)",
      inputSchema: ArchiveInputSchema,
      outputSchema: ArchiveOutputSchema,
    })
      .branch([
        [async ({ inputData }) => inputData.saveToNotes, archiveNotesAndMemoryStep],
        [
          async ({ inputData }) => !inputData.saveToNotes && inputData.saveToMemory,
          archiveMemoryOnlyStep,
        ],
        [
          async ({ inputData }) => !inputData.saveToNotes && !inputData.saveToMemory,
          archiveNoopStep,
        ],
      ])
      .map(async ({ inputData, getInitData }) => {
        const init = getInitData<ArchiveInput>();
        const branchOut =
          inputData["archive-notes-and-memory"] ??
          inputData["archive-memory-only"] ??
          inputData["archive-noop"];
        return {
          savedToNotes: branchOut?.savedToNotes ?? false,
          savedToMemory: branchOut?.savedToMemory ?? false,
          title: branchOut?.title ?? init?.title ?? "",
          markdown: branchOut?.markdown ?? init?.markdown ?? "",
        };
      })
      .commit();
  }

  private async persistToMemory(input: {
    title: string;
    markdown: string;
    sourceMode: "chat" | "code";
    kind: "summary" | "code_context";
    workflowTag: string;
    metadata?: Record<string, unknown>;
  }): Promise<boolean> {
    const content = `${input.title}\n${input.markdown.slice(0, 1200)}`;
    const metadata = { workflow: input.workflowTag, ...(input.metadata ?? {}) };
    if (!this.deps.memoryEngine) return false;
    const savePromise = this.deps.memoryEngine.saveContextNote({
      sourceMode: input.sourceMode,
      kind: input.kind,
      content,
      importance: 0.75,
      metadata,
    });
    return savePromise.then(() => true).catch(() => false);
  }

  // ---------------------------------------------------------------------------
  // Workflow 1: Daily Briefing
  //   Nested(parallel + map) -> .map -> .dountil -> suspend/resume -> .branch(Nested | skip) -> .map
  // ---------------------------------------------------------------------------

  private createDailyBriefingWorkflow(
    contextCollectorSubWorkflow: ReturnType<MatrixWorkflowEngine["createContextCollectorSubWorkflow"]>,
    memoryArchiveSubWorkflow: ReturnType<MatrixWorkflowEngine["createMemoryArchiveSubWorkflow"]>,
  ) {
    const draftLoopSchema = z.object({
      modelTier: z.string(),
      calendarSummary: z.string(),
      notesSummary: z.string(),
      workingMemory: z.string(),
      gitSummary: z.string(),
      suggestedTitle: z.string(),
      briefingMarkdown: z.string(),
      iteration: z.number().int(),
      maxIterations: z.number().int(),
      passedQuality: z.boolean(),
    });

    const draftBriefingStep = createStep({
      id: "draft-briefing",
      description: "Draft or refine structured Markdown daily briefing until quality gate passes",
      inputSchema: draftLoopSchema,
      outputSchema: draftLoopSchema,
      execute: async ({ inputData }) => {
        const nextIteration = inputData.iteration + 1;
        const resolved = this.deps.modelRouter.resolve(
          inputData.modelTier as ModelTier,
          "chat",
        );
        const today = new Date().toISOString().slice(0, 10);
        const suggestedTitle = inputData.suggestedTitle || `Matrix 每日晨报 (${today})`;

        const refinementNote =
          nextIteration > 1 && inputData.briefingMarkdown
            ? `上一版草稿内容过短或缺少分节，请在此基础上补全结构化分节（今日重点、日程安排、项目进展、待办建议）：\n${inputData.briefingMarkdown}`
            : "";

        const prompt = [
          `请为我生成一份简洁、可执行的中文每日晨报（日期：${today}），使用清晰 Markdown 分节（今日重点、日程安排、项目进展、待办建议）。`,
          refinementNote,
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
          async () => this.generateWorkflowText(resolved, prompt, 2048),
        );

        const briefingMarkdown = text || `# ${suggestedTitle}\n\n暂无待办事项。`;
        const hasSections = briefingMarkdown.includes("#") || briefingMarkdown.includes("-");
        const passedQuality = briefingMarkdown.length >= 60 && hasSections;

        return {
          ...inputData,
          suggestedTitle,
          briefingMarkdown,
          iteration: nextIteration,
          passedQuality,
        };
      },
    });

    const approvalDecisionSchema = z.object({
      approved: z.boolean(),
      title: z.string(),
      markdown: z.string(),
      saveToNotes: z.boolean(),
      saveToMemory: z.boolean(),
      sourceMode: z.enum(["chat", "code"]),
      kind: z.enum(["summary", "code_context"]),
      workflowTag: z.string(),
      iterations: z.number().int(),
    });

    const approvalGateStep = createStep({
      id: "approval-gate",
      description: "Suspend for human approval before branching to archive sub-workflow",
      inputSchema: draftLoopSchema,
      outputSchema: approvalDecisionSchema,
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
            approved: false,
            title: inputData.suggestedTitle,
            markdown: inputData.briefingMarkdown,
            saveToNotes: false,
            saveToMemory: false,
            sourceMode: "chat" as const,
            kind: "summary" as const,
            workflowTag: "daily-briefing",
            iterations: inputData.iteration,
          };
        }

        const approved = Boolean(resumeData.approved);
        const finalTitle = resumeData.customTitle?.trim() || inputData.suggestedTitle;
        return {
          approved,
          title: finalTitle,
          markdown: inputData.briefingMarkdown,
          saveToNotes: approved,
          saveToMemory: approved,
          sourceMode: "chat" as const,
          kind: "summary" as const,
          workflowTag: "daily-briefing",
          iterations: inputData.iteration,
        };
      },
    });

    const previewOnlyStep = createStep({
      id: "preview-only",
      description: "Return briefing preview without persisting to Apple Notes or Memory",
      inputSchema: ArchiveInputSchema,
      outputSchema: ArchiveOutputSchema,
      execute: async ({ inputData }) => ({
        savedToNotes: false,
        savedToMemory: false,
        title: inputData.title,
        markdown: inputData.markdown,
      }),
    });

    return createWorkflow({
      id: "daily-briefing",
      description:
        "Generate a daily briefing via nested parallel context collection, dountil quality loop, human approval gate, and conditional archive branch",
      inputSchema: z.object({
        modelTier: z.enum(["local", "cloud-fast"]).default("local"),
        workspacePath: z.string().optional(),
        maxIterations: z.number().int().min(1).max(4).optional(),
      }),
      outputSchema: z.object({
        savedToNotes: z.boolean(),
        savedToMemory: z.boolean(),
        title: z.string(),
        briefingMarkdown: z.string(),
        iterations: z.number().int(),
        approved: z.boolean(),
      }),
    })
      .then(contextCollectorSubWorkflow)
      .map(async ({ inputData }) => ({
        modelTier: inputData.modelTier,
        calendarSummary: inputData.calendarSummary,
        notesSummary: inputData.notesSummary,
        workingMemory: inputData.workingMemory,
        gitSummary: inputData.gitSummary,
        suggestedTitle: `Matrix 每日晨报 (${new Date().toISOString().slice(0, 10)})`,
        briefingMarkdown: "",
        iteration: 0,
        maxIterations: inputData.maxIterations,
        passedQuality: false,
      }))
      .dountil(
        draftBriefingStep,
        async ({ inputData }) =>
          inputData.passedQuality || inputData.iteration >= inputData.maxIterations,
      )
      .then(approvalGateStep)
      .map(async ({ inputData }): Promise<ArchiveInput> => ({
        title: inputData.title,
        markdown: inputData.markdown,
        saveToNotes: inputData.saveToNotes,
        saveToMemory: inputData.saveToMemory,
        sourceMode: inputData.sourceMode,
        kind: inputData.kind,
        workflowTag: inputData.workflowTag,
      }))
      .branch([
        [async ({ inputData }) => inputData.saveToNotes || inputData.saveToMemory, memoryArchiveSubWorkflow],
        [async ({ inputData }) => !inputData.saveToNotes && !inputData.saveToMemory, previewOnlyStep],
      ])
      .map(async ({ inputData, getStepResult }) => {
        const decision = getStepResult(approvalGateStep);
        const archived = inputData["memory-archive"] ?? inputData["preview-only"];
        return {
          savedToNotes: archived?.savedToNotes ?? false,
          savedToMemory: archived?.savedToMemory ?? false,
          title: archived?.title ?? decision?.title ?? "",
          briefingMarkdown: archived?.markdown ?? decision?.markdown ?? "",
          iterations: decision?.iterations ?? 1,
          approved: decision?.approved ?? false,
        };
      })
      .commit();
  }

  // ---------------------------------------------------------------------------
  // Workflow 2: Workspace Audit
  //   .parallel -> .map -> .foreach -> .map -> .branch(deep | quick) -> .map -> Nested(archive) -> .map
  // ---------------------------------------------------------------------------

  private createWorkspaceAuditWorkflow(
    memoryArchiveSubWorkflow: ReturnType<MatrixWorkflowEngine["createMemoryArchiveSubWorkflow"]>,
  ) {
    const auditInputSchema = z.object({
      workspacePath: z.string().optional(),
      modelTier: z.enum(["local", "cloud-fast"]).default("cloud-fast"),
      auditMode: z.enum(["auto", "quick", "deep"]).optional(),
      maxModules: z.number().int().min(1).max(16).optional(),
    });

    const scanStructureStep = createStep({
      id: "scan-structure",
      description: "Scan workspace top-level entries",
      inputSchema: auditInputSchema,
      outputSchema: z.object({
        workspacePath: z.string(),
        topLevelEntries: z.array(z.string()),
      }),
      execute: async ({ inputData }) => {
        const ws = this.resolveWorkflowWorkspace(inputData.workspacePath);
        const topLevelEntries = existsSync(ws)
          ? readdirSync(ws)
              .filter((n) => !n.startsWith(".") && n !== "node_modules")
              .slice(0, 40)
          : [];
        return { workspacePath: ws, topLevelEntries };
      },
    });

    const readReadmeStep = createStep({
      id: "read-readme",
      description: "Read repository README excerpt within workspace boundary",
      inputSchema: auditInputSchema,
      outputSchema: z.object({ readmeExcerpt: z.string() }),
      execute: async ({ inputData }) => {
        const ws = this.resolveWorkflowWorkspace(inputData.workspacePath);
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
            // Skip unreadable or escaping symlink safely
          }
        }
        return { readmeExcerpt };
      },
    });

    const checkGitStep = createStep({
      id: "check-git-status",
      description: "Inspect repository Git status",
      inputSchema: auditInputSchema,
      outputSchema: z.object({ gitStatus: z.string(), hasDirtyChanges: z.boolean() }),
      execute: async ({ inputData }) => {
        const ws = this.resolveWorkflowWorkspace(inputData.workspacePath);
        const gitRes = await this.deps.mcpHub
          .invokeTool("git.status", { workspacePath: ws })
          .catch((e) => ({ error: String(e) }));
        const serialized = JSON.stringify(gitRes).slice(0, 1500);
        const hasDirtyChanges =
          serialized.includes("modified") ||
          serialized.includes("untracked") ||
          serialized.includes("staged");
        return { gitStatus: serialized, hasDirtyChanges };
      },
    });

    const moduleTargetSchema = z.object({
      workspacePath: z.string(),
      entryName: z.string(),
    });

    const moduleInspectionSchema = z.object({
      entryName: z.string(),
      isDirectory: z.boolean(),
      childCount: z.number().int(),
      manifests: z.array(z.string()),
    });

    const inspectModuleStep = createStep({
      id: "inspect-module",
      description: "Inspect an individual top-level module directory or file",
      inputSchema: moduleTargetSchema,
      outputSchema: moduleInspectionSchema,
      execute: async ({ inputData }) => {
        const fullPath = resolve(inputData.workspacePath, inputData.entryName);
        const allowedRoots = getAllowedWorkspaceRoots(this.deps.config);
        try {
          assertPathInsideRoots(allowedRoots, fullPath);
          const stats = statSync(fullPath);
          if (!stats.isDirectory()) {
            return {
              entryName: inputData.entryName,
              isDirectory: false,
              childCount: 0,
              manifests: [],
            };
          }
          const children = readdirSync(fullPath).filter(
            (name) => !name.startsWith(".") && name !== "node_modules",
          );
          const manifestCandidates = new Set([
            "package.json",
            "Package.swift",
            "Cargo.toml",
            "pyproject.toml",
            "Dockerfile",
            "docker-compose.yml",
            "tsconfig.json",
          ]);
          const manifests = children.filter((c) => manifestCandidates.has(c));
          return {
            entryName: inputData.entryName,
            isDirectory: true,
            childCount: children.length,
            manifests,
          };
        } catch {
          return {
            entryName: inputData.entryName,
            isDirectory: false,
            childCount: 0,
            manifests: [],
          };
        }
      },
    });

    const auditBranchInputSchema = z.object({
      workspacePath: z.string(),
      modelTier: z.enum(["local", "cloud-fast"]),
      auditMode: z.enum(["quick", "deep"]),
      topLevelEntries: z.array(z.string()),
      gitStatus: z.string(),
      readmeExcerpt: z.string(),
      moduleSummaries: z.array(moduleInspectionSchema),
    });

    const auditReportSchema = z.object({
      workspacePath: z.string(),
      auditMode: z.enum(["quick", "deep"]),
      reportMarkdown: z.string(),
    });

    const deepAuditStep = createStep({
      id: "deep-audit-report",
      description: "Generate deep architecture, module breakdown, and risk audit report",
      inputSchema: auditBranchInputSchema,
      outputSchema: auditReportSchema,
      execute: async ({ inputData }) => {
        const resolved = this.deps.modelRouter.resolve(
          inputData.modelTier as ModelTier,
          "code",
        );
        const moduleLines = inputData.moduleSummaries
          .map(
            (m) =>
              `- ${m.entryName} (${m.isDirectory ? `目录, ${m.childCount} 项` : "文件"}${m.manifests.length ? `, 清单: ${m.manifests.join(", ")}` : ""})`,
          )
          .join("\n");

        const reportMarkdown = await this.deps.modelRouter.executeWithGuard(
          resolved,
          "mastra:workflow:workspace-audit:deep",
          async () =>
            this.generateWorkflowText(
              resolved,
              [
                `请针对项目目录 ${inputData.workspacePath} 输出一份深度架构与健康度巡检报告（中文 Markdown，包含：模块结构评价、子模块清单分析、当前 Git 变更状态、潜在风险与优先级建议）。`,
                `顶层目录：${inputData.topLevelEntries.join(", ")}`,
                moduleLines ? `子模块扫描结果：\n${moduleLines}` : "",
                `Git 状态：${inputData.gitStatus}`,
                inputData.readmeExcerpt ? `README 摘录：\n${inputData.readmeExcerpt}` : "",
              ]
                .filter(Boolean)
                .join("\n\n"),
              2048,
            ),
        );

        return {
          workspacePath: inputData.workspacePath,
          auditMode: "deep" as const,
          reportMarkdown: reportMarkdown || `# Workspace Deep Audit (${inputData.workspacePath})`,
        };
      },
    });

    const quickAuditStep = createStep({
      id: "quick-audit-report",
      description: "Generate concise quick workspace health summary",
      inputSchema: auditBranchInputSchema,
      outputSchema: auditReportSchema,
      execute: async ({ inputData }) => {
        const resolved = this.deps.modelRouter.resolve(
          inputData.modelTier as ModelTier,
          "code",
        );
        const reportMarkdown = await this.deps.modelRouter.executeWithGuard(
          resolved,
          "mastra:workflow:workspace-audit:quick",
          async () =>
            this.generateWorkflowText(
              resolved,
              [
                `请针对项目目录 ${inputData.workspacePath} 输出一份精炼的快速健康度摘要（中文 Markdown，包含：结构概览、Git 状态与下一步建议）。`,
                `顶层目录：${inputData.topLevelEntries.join(", ")}`,
                `Git 状态：${inputData.gitStatus}`,
              ].join("\n\n"),
              1024,
            ),
        );

        return {
          workspacePath: inputData.workspacePath,
          auditMode: "quick" as const,
          reportMarkdown: reportMarkdown || `# Workspace Quick Audit (${inputData.workspacePath})`,
        };
      },
    });

    return createWorkflow({
      id: "workspace-audit",
      description:
        "Inspect repository via parallel scanners, foreach module analysis, conditional deep/quick branch, and nested memory archive",
      inputSchema: auditInputSchema,
      outputSchema: z.object({
        workspacePath: z.string(),
        reportMarkdown: z.string(),
        auditMode: z.enum(["quick", "deep"]),
        savedToMemory: z.boolean(),
      }),
    })
      .parallel([scanStructureStep, readReadmeStep, checkGitStep])
      .map(async ({ inputData, getInitData }) => {
        const init = getInitData<z.infer<typeof auditInputSchema>>();
        const limit = init?.maxModules ?? 8;
        const ws = inputData["scan-structure"].workspacePath;
        const entries = inputData["scan-structure"].topLevelEntries.slice(0, limit);
        return entries.map((entryName) => ({ workspacePath: ws, entryName }));
      })
      .foreach(inspectModuleStep, { concurrency: 4 })
      .map(async ({ inputData, getStepResult, getInitData }) => {
        const init = getInitData<z.infer<typeof auditInputSchema>>();
        const structure = getStepResult(scanStructureStep);
        const readme = getStepResult(readReadmeStep);
        const git = getStepResult(checkGitStep);
        const requestedMode = init?.auditMode ?? "auto";
        const resolvedMode: "quick" | "deep" =
          requestedMode === "auto"
            ? git.hasDirtyChanges || inputData.length >= 3
              ? "deep"
              : "quick"
            : requestedMode;

        return {
          workspacePath: structure.workspacePath,
          modelTier: init?.modelTier ?? "cloud-fast",
          auditMode: resolvedMode,
          topLevelEntries: structure.topLevelEntries,
          gitStatus: git.gitStatus,
          readmeExcerpt: readme.readmeExcerpt,
          moduleSummaries: inputData,
        };
      })
      .branch([
        [async ({ inputData }) => inputData.auditMode === "deep", deepAuditStep],
        [async ({ inputData }) => inputData.auditMode === "quick", quickAuditStep],
      ])
      .map(async ({ inputData }) => {
        const report = inputData["deep-audit-report"] ?? inputData["quick-audit-report"];
        const ws = report?.workspacePath ?? "";
        const mode = report?.auditMode ?? "quick";
        return {
          title: `Workspace Audit (${ws}) [${mode}]`,
          markdown: report?.reportMarkdown ?? "",
          saveToNotes: false,
          saveToMemory: true,
          sourceMode: "code" as const,
          kind: "code_context" as const,
          workflowTag: "workspace-audit",
          metadata: { workspacePath: ws, auditMode: mode },
        };
      })
      .then(memoryArchiveSubWorkflow)
      .map(async ({ inputData, getStepResult }) => {
        const deep = getStepResult(deepAuditStep);
        const quick = getStepResult(quickAuditStep);
        const report = deep ?? quick;
        return {
          workspacePath: report?.workspacePath ?? "",
          reportMarkdown: inputData.markdown,
          auditMode: (report?.auditMode ?? "quick") as "quick" | "deep",
          savedToMemory: inputData.savedToMemory,
        };
      })
      .commit();
  }

  // ---------------------------------------------------------------------------
  // Workflow 3: Iterative Research
  //   .then(plan queries) -> .foreach(gather evidence) -> .map -> .dowhile(refine) -> .branch(Nested | skip) -> .map
  // ---------------------------------------------------------------------------

  private createIterativeResearchWorkflow(
    memoryArchiveSubWorkflow: ReturnType<MatrixWorkflowEngine["createMemoryArchiveSubWorkflow"]>,
  ) {
    const researchInputSchema = z.object({
      topic: z.string().min(1).default("Matrix-AI 架构与近期工作进展"),
      queries: z.array(z.string().min(1)).max(6).optional(),
      modelTier: z.enum(["local", "cloud-fast"]).default("cloud-fast"),
      maxIterations: z.number().int().min(1).max(4).default(2),
      saveToMemory: z.boolean().default(true),
    });

    const queryTargetSchema = z.object({
      query: z.string(),
    });

    const queryEvidenceSchema = z.object({
      query: z.string(),
      snippets: z.array(z.string()),
    });

    const planQueriesStep = createStep({
      id: "plan-research-queries",
      description: "Expand research topic into sub-queries for concurrent evidence retrieval",
      inputSchema: researchInputSchema,
      outputSchema: z.array(queryTargetSchema),
      execute: async ({ inputData }) => {
        if (inputData.queries && inputData.queries.length > 0) {
          return inputData.queries.map((q) => ({ query: q.trim() })).filter((q) => q.query.length > 0);
        }
        const topic = inputData.topic.trim();
        return [
          { query: topic },
          { query: `${topic} 架构 设计` },
          { query: `${topic} 风险 待办` },
        ];
      },
    });

    const gatherEvidenceStep = createStep({
      id: "gather-query-evidence",
      description: "Retrieve semantic memory snippets for a single sub-query",
      inputSchema: queryTargetSchema,
      outputSchema: queryEvidenceSchema,
      execute: async ({ inputData }) => {
        const hits = this.deps.memoryEngine
          ? await this.deps.memoryEngine
              .recallSemantic(inputData.query, { topK: 3, threshold: 0.05 })
              .catch(() => [])
          : [];

        const snippets = hits
          .map((h) => String((h as { content?: unknown }).content ?? "").slice(0, 300))
          .filter(Boolean);

        return {
          query: inputData.query,
          snippets,
        };
      },
    });

    const researchLoopSchema = z.object({
      topic: z.string(),
      modelTier: z.string(),
      evidenceMarkdown: z.string(),
      findingsCount: z.number().int(),
      reportMarkdown: z.string(),
      iteration: z.number().int(),
      maxIterations: z.number().int(),
      needsRefinement: z.boolean(),
      saveToMemory: z.boolean(),
    });

    const synthesizeResearchStep = createStep({
      id: "synthesize-research",
      description: "Synthesize and iteratively refine research brief while quality check requires refinement",
      inputSchema: researchLoopSchema,
      outputSchema: researchLoopSchema,
      execute: async ({ inputData }) => {
        const nextIteration = inputData.iteration + 1;
        const resolved = this.deps.modelRouter.resolve(
          inputData.modelTier as ModelTier,
          "chat",
        );

        const prompt = [
          `请围绕主题「${inputData.topic}」输出结构化中文 Markdown 研报（包含：核心结论、证据汇总、风险与行动建议）。`,
          inputData.reportMarkdown
            ? `请在第 ${nextIteration} 轮迭代中完善上一版草稿，补充结构与可执行建议：\n${inputData.reportMarkdown}`
            : "",
          inputData.evidenceMarkdown
            ? `检索到的相关记忆证据：\n${inputData.evidenceMarkdown}`
            : "当前记忆库暂无直接命中，请结合主题给出调研框架与建议。",
        ]
          .filter(Boolean)
          .join("\n\n");

        const text = await this.deps.modelRouter.executeWithGuard(
          resolved,
          "mastra:workflow:iterative-research",
          async () => this.generateWorkflowText(resolved, prompt, 2048),
        );

        const reportMarkdown = text || `# ${inputData.topic}\n\n暂无研究结论。`;
        const needsRefinement = reportMarkdown.length < 80 || !reportMarkdown.includes("#");

        return {
          ...inputData,
          reportMarkdown,
          iteration: nextIteration,
          needsRefinement,
        };
      },
    });

    const skipResearchArchiveStep = createStep({
      id: "skip-research-archive",
      description: "Return research report without persisting to memory",
      inputSchema: ArchiveInputSchema,
      outputSchema: ArchiveOutputSchema,
      execute: async ({ inputData }) => ({
        savedToNotes: false,
        savedToMemory: false,
        title: inputData.title,
        markdown: inputData.markdown,
      }),
    });

    return createWorkflow({
      id: "iterative-research",
      description:
        "Expand topic into sub-queries, gather evidence with foreach, refine via dowhile loop, and conditionally archive via nested sub-workflow",
      inputSchema: researchInputSchema,
      outputSchema: z.object({
        topic: z.string(),
        reportMarkdown: z.string(),
        iterations: z.number().int(),
        findingsCount: z.number().int(),
        savedToMemory: z.boolean(),
      }),
    })
      .then(planQueriesStep)
      .foreach(gatherEvidenceStep, { concurrency: 3 })
      .map(async ({ inputData, getInitData }) => {
        const init = getInitData<z.infer<typeof researchInputSchema>>();
        const findingsCount = inputData.reduce((acc, item) => acc + item.snippets.length, 0);
        const evidenceMarkdown = inputData
          .map((item) =>
            item.snippets.length > 0
              ? `### ${item.query}\n${item.snippets.map((s) => `- ${s}`).join("\n")}`
              : "",
          )
          .filter(Boolean)
          .join("\n\n");

        return {
          topic: init?.topic ?? "Matrix-AI 架构与近期工作进展",
          modelTier: init?.modelTier ?? "cloud-fast",
          evidenceMarkdown,
          findingsCount,
          reportMarkdown: "",
          iteration: 0,
          maxIterations: init?.maxIterations ?? 2,
          needsRefinement: true,
          saveToMemory: init?.saveToMemory ?? true,
        };
      })
      .dowhile(
        synthesizeResearchStep,
        async ({ inputData }) =>
          inputData.needsRefinement && inputData.iteration < inputData.maxIterations,
      )
      .map(async ({ inputData }): Promise<ArchiveInput> => ({
        title: `Iterative Research: ${inputData.topic}`,
        markdown: inputData.reportMarkdown,
        saveToNotes: false,
        saveToMemory: inputData.saveToMemory,
        sourceMode: "chat",
        kind: "summary",
        workflowTag: "iterative-research",
      }))
      .branch([
        [async ({ inputData }) => inputData.saveToMemory, memoryArchiveSubWorkflow],
        [async ({ inputData }) => !inputData.saveToMemory, skipResearchArchiveStep],
      ])
      .map(async ({ inputData, getStepResult }) => {
        const loopRes = getStepResult(synthesizeResearchStep);
        const archived = inputData["memory-archive"] ?? inputData["skip-research-archive"];
        return {
          topic: loopRes.topic,
          reportMarkdown: archived?.markdown ?? loopRes.reportMarkdown,
          iterations: loopRes.iteration,
          findingsCount: loopRes.findingsCount,
          savedToMemory: archived?.savedToMemory ?? false,
        };
      })
      .commit();
  }
}
