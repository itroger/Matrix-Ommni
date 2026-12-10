import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { RequestContext } from "@mastra/core/request-context";
import { InMemoryStore, type MastraCompositeStore } from "@mastra/core/storage";
import type { PostgresStore } from "@mastra/pg";
import {
  createStep,
  createWorkflow,
  type AnyWorkflow,
  type Run,
  type WorkflowStreamEvent,
} from "@mastra/core/workflows";
import { z } from "zod";
import type {
  CoreConfig,
  ModelRouter,
  PgVectorStore,
  ResolvedModel,
} from "@matrix-agent/core-infra";
import {
  assertPathInsideRoots,
  getAllowedWorkspaceRoots,
  isSensitiveFilePath,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type {
  ModelTier,
  WorkflowStreamEventEnvelope,
  WorkflowSummary,
} from "@matrix-agent/shared-types";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import {
  createMatrixMastraStorage,
  type MatrixMemoryEngine,
} from "../memory/mastra-memory.ts";

export type { WorkflowSummary, WorkflowStreamEventEnvelope };

export type WorkflowControlFlowPrimitive =
  | "parallel"
  | "branch"
  | "dowhile"
  | "dountil"
  | "foreach"
  | "map"
  | "nested"
  | "suspend-resume";

export interface WorkflowRegistration {
  id: string;
  name: string;
  description: string;
  supportsSuspendResume: boolean;
  controlFlow: WorkflowControlFlowPrimitive[];
  tags?: string[];
  /** Hidden from default user-facing list when used only as a reusable nested sub-workflow. */
  isSubWorkflow?: boolean;
  workflow: AnyWorkflow;
}

export interface WorkflowDeps {
  config: CoreConfig;
  modelRouter: ModelRouter;
  store: PgVectorStore;
  memoryEngine?: MatrixMemoryEngine;
  mcpHub: MatrixMCPHub;
  /** Optional shared Mastra runtime (e.g. unified hub for Mastra Studio / @mastra/hono). */
  mastra?: Mastra;
  /** Optional Mastra storage adapter when running standalone without a shared `mastra` instance. */
  storage?: MastraCompositeStore | PostgresStore;
  /** Optional additional workflows registered at engine startup. */
  customWorkflows?: WorkflowRegistration[];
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

export interface WorkflowRunStateSummary {
  runId: string;
  workflowId: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  eventCount: number;
  stepStatuses: Record<string, string>;
}

export interface WorkflowRunStreamHandle {
  runId: string;
  workflowId: string;
  stream: AsyncGenerator<WorkflowStreamEventEnvelope, void, unknown>;
  result: Promise<WorkflowRunOutcome>;
}

/** A run entry older than this is evicted from `activeRuns` / `runEvents`. */
const ACTIVE_RUN_TTL_MS = 24 * 60 * 60_000;
/** Max buffered stream events retained per run for late `watch()` subscribers. */
const MAX_RUN_EVENTS_BUFFER = 256;

const ArchiveInputSchema = z.object({
  title: z.string(),
  markdown: z.string(),
  saveToNotes: z.boolean().default(false),
  saveToMemory: z.boolean().default(true),
  sourceMode: z.enum(["chat", "code"]).default("chat"),
  kind: z.enum(["summary", "code_context"]).default("summary"),
  workflowTag: z.string().default("workflow"),
  metadata: z.record(z.unknown()).optional(),
});
type ArchiveInput = z.infer<typeof ArchiveInputSchema>;

const ArchiveOutputSchema = z.object({
  savedToNotes: z.boolean(),
  savedToMemory: z.boolean(),
  title: z.string(),
  markdown: z.string(),
});

const TERMINAL_EVENT_TYPES = new Set([
  "workflow-finish",
  "workflow-canceled",
  "workflow-step-suspended",
  "workflow-error",
]);

interface ActiveRunEntry {
  workflowId: string;
  run: Run;
  status: string;
  createdAt: string;
  updatedAt: string;
  lastActiveAt: number;
  stepStatuses: Record<string, string>;
  events: WorkflowStreamEventEnvelope[];
  watchers: Set<(event: WorkflowStreamEventEnvelope) => void>;
  unwatchMastra?: () => void;
}

/**
 * Hosts native Mastra vNext Workflows with dynamic registration, rich control-flow
 * primitives (`.parallel()`, `.branch()`, `.dowhile()`, `.dountil()`, `.foreach()`,
 * `.map()`, nested sub-workflows, `suspend/resume`), and real-time streaming / watch
 * subscriptions (`run.stream()`, `run.resumeStream()`, `run.watch()`).
 */
type WorkflowDisplayMeta = Omit<WorkflowRegistration, "workflow">;

export class MatrixWorkflowEngine {
  private readonly deps: WorkflowDeps;
  private readonly mastra: Mastra;
  private readonly workflowStepAgent: Agent;
  /** Lightweight display metadata (UI labels/tags); workflows themselves live solely in `this.mastra`. */
  private readonly workflowMeta = new Map<string, WorkflowDisplayMeta>();
  private readonly activeRuns = new Map<string, ActiveRunEntry>();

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
      this.mastra = new Mastra({
        storage: storage as unknown as NonNullable<ConstructorParameters<typeof Mastra>[0]>["storage"],
      });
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

    // Reusable nested sub-workflows
    const contextCollectorSubWorkflow = this.createContextCollectorSubWorkflow();
    const memoryArchiveSubWorkflow = this.createMemoryArchiveSubWorkflow();

    this.registerWorkflow({
      id: "context-collector",
      name: "上下文并行采集子工作流",
      description: "使用 .parallel() 并行采集日历、Apple Notes、Working Memory 与 Git 状态并经 .map() 归约。",
      supportsSuspendResume: false,
      controlFlow: ["parallel", "map"],
      tags: ["subworkflow", "context"],
      isSubWorkflow: true,
      workflow: contextCollectorSubWorkflow,
    });

    this.registerWorkflow({
      id: "memory-archive",
      name: "多目标归档子工作流",
      description: "使用 .branch() 按目标路由归档至 Apple Notes 与 pgvector 长期记忆并经 .map() 汇总回执。",
      supportsSuspendResume: false,
      controlFlow: ["branch", "map"],
      tags: ["subworkflow", "archive"],
      isSubWorkflow: true,
      workflow: memoryArchiveSubWorkflow,
    });

    // Built-in top-level workflows (registered dynamically, never hardcoded)
    this.registerWorkflow({
      id: "daily-briefing",
      name: "每日晨报工作流",
      description:
        "嵌套并行上下文采集子工作流，经 .dountil() 质量打磨循环生成晨报，挂起等待人工审批后按 .branch() 路由至归档子工作流或仅预览。",
      supportsSuspendResume: true,
      controlFlow: ["nested", "parallel", "map", "dountil", "suspend-resume", "branch"],
      tags: ["briefing", "apple-notes", "memory"],
      workflow: this.createDailyBriefingWorkflow(
        contextCollectorSubWorkflow,
        memoryArchiveSubWorkflow,
      ),
    });

    this.registerWorkflow({
      id: "workspace-audit",
      name: "项目架构与健康度巡检",
      description:
        "使用 .parallel() 并行采集仓库目录、README 与 Git 状态，.foreach() 并发扫描各子模块，按 .branch() 分流深度/快速巡检并嵌套归档子工作流。",
      supportsSuspendResume: false,
      controlFlow: ["parallel", "map", "foreach", "branch", "nested"],
      tags: ["workspace", "audit", "code"],
      workflow: this.createWorkspaceAuditWorkflow(memoryArchiveSubWorkflow),
    });

    this.registerWorkflow({
      id: "iterative-research",
      name: "迭代研究与证据综合工作流",
      description:
        "将主题拆解为子检索词，通过 .foreach() 并发检索记忆与笔记证据，经 .dowhile() 循环迭代优化研报并按 .branch() 决定是否归档。",
      supportsSuspendResume: false,
      controlFlow: ["foreach", "map", "dowhile", "branch", "nested"],
      tags: ["research", "memory", "iterative"],
      workflow: this.createIterativeResearchWorkflow(memoryArchiveSubWorkflow),
    });

    for (const custom of deps.customWorkflows ?? []) {
      this.registerWorkflow(custom);
    }
  }

  // ---------------------------------------------------------------------------
  // Dynamic Workflow Registry
  // ---------------------------------------------------------------------------

  registerWorkflow(registration: WorkflowRegistration): void {
    const { workflow, ...meta } = registration;
    this.workflowMeta.set(registration.id, meta);
    this.mastra.addWorkflow(workflow, registration.id);
  }

  private async generateWorkflowText(
    resolved: ResolvedModel,
    prompt: string,
    maxOutputTokens: number,
  ): Promise<string> {
    const requestContext = new RequestContext();
    requestContext.set("resolvedModel", resolved);
    const res = await this.workflowStepAgent.generate(prompt, {
      requestContext,
      modelSettings: { maxOutputTokens },
    });
    return (res.text ?? "").trim();
  }

  unregisterWorkflow(workflowId: string): boolean {
    const deleted = this.workflowMeta.delete(workflowId);
    const mastraAny = this.mastra as unknown as {
      removeWorkflow?: (id: string) => void;
    };
    if (typeof mastraAny.removeWorkflow === "function") {
      try {
        mastraAny.removeWorkflow(workflowId);
      } catch {
        // Ignore if workflow was not present in Mastra
      }
    }
    return deleted;
  }

  hasWorkflow(workflowId: string): boolean {
    return this.workflowMeta.has(workflowId);
  }

  getMastra(): Mastra {
    return this.mastra;
  }

  getRegisteredWorkflows(): Record<string, AnyWorkflow> {
    return this.mastra.listWorkflows() as unknown as Record<string, AnyWorkflow>;
  }

  listWorkflows(options?: { includeSubWorkflows?: boolean }): WorkflowSummary[] {
    const includeSub = options?.includeSubWorkflows ?? false;
    const summaries: WorkflowSummary[] = [];
    const seen = new Set<string>();
    for (const meta of this.workflowMeta.values()) {
      seen.add(meta.id);
      if (!includeSub && meta.isSubWorkflow) continue;
      summaries.push({
        id: meta.id,
        name: meta.name,
        description: meta.description,
        supportsSuspendResume: meta.supportsSuspendResume,
        controlFlow: [...meta.controlFlow],
        tags: meta.tags ? [...meta.tags] : undefined,
      });
    }
    // Include any additional workflows registered directly on `this.mastra`
    // (e.g. evented workflows) so callers see the unified Mastra registry.
    for (const [id, wf] of Object.entries(this.getRegisteredWorkflows())) {
      if (seen.has(id) || id.startsWith("__")) continue;
      const wfObj = wf as unknown as { description?: string };
      summaries.push({
        id,
        name: id,
        description: wfObj?.description ?? "",
        supportsSuspendResume: true,
        controlFlow: [],
      });
    }
    return summaries;
  }

  private resolveRegisteredWorkflow(workflowId: string): AnyWorkflow {
    if (!this.workflowMeta.has(workflowId)) {
      throw new Error(`Workflow "${workflowId}" is not registered`);
    }
    return this.mastra.getWorkflow(workflowId);
  }

  // ---------------------------------------------------------------------------
  // Run Lifecycle, Watch Subscriptions & Streaming
  // ---------------------------------------------------------------------------

  private sweepStaleActiveRuns(): void {
    const cutoff = Date.now() - ACTIVE_RUN_TTL_MS;
    for (const [runId, entry] of Array.from(this.activeRuns)) {
      if (entry.lastActiveAt < cutoff) {
        entry.unwatchMastra?.();
        entry.watchers.clear();
        this.activeRuns.delete(runId);
      }
    }
  }

  private normalizeStreamEvent(
    workflowId: string,
    runId: string,
    raw: WorkflowStreamEvent,
  ): WorkflowStreamEventEnvelope {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const payload = (raw as any)?.payload as Record<string, unknown> | undefined;
    const stepId =
      typeof payload?.id === "string"
        ? payload.id
        : typeof (raw as { id?: unknown })?.id === "string"
          ? String((raw as { id?: unknown }).id)
          : undefined;
    const status =
      typeof payload?.status === "string"
        ? payload.status
        : typeof payload?.workflowStatus === "string"
          ? payload.workflowStatus
          : undefined;

    return {
      runId,
      workflowId,
      type: raw.type,
      stepId,
      status,
      timestamp: new Date().toISOString(),
      payload: payload ?? {},
    };
  }

  private recordRunEvent(entry: ActiveRunEntry, event: WorkflowStreamEventEnvelope): void {
    entry.lastActiveAt = Date.now();
    entry.updatedAt = event.timestamp;

    if (event.stepId && event.status) {
      entry.stepStatuses[event.stepId] = event.status;
    } else if (event.stepId && event.type === "workflow-step-start") {
      entry.stepStatuses[event.stepId] = "running";
    } else if (event.stepId && event.type === "workflow-step-finish") {
      if (entry.stepStatuses[event.stepId] === "running") {
        entry.stepStatuses[event.stepId] = "success";
      }
    }

    if (event.type === "workflow-start") {
      entry.status = "running";
    } else if (event.type === "workflow-step-suspended") {
      entry.status = "suspended";
    } else if (event.type === "workflow-finish" && event.status) {
      entry.status = event.status;
    } else if (event.type === "workflow-canceled") {
      entry.status = "canceled";
    } else if (event.type === "workflow-error") {
      entry.status = "failed";
    }

    entry.events.push(event);
    if (entry.events.length > MAX_RUN_EVENTS_BUFFER) {
      entry.events.shift();
    }

    for (const listener of Array.from(entry.watchers)) {
      try {
        listener(event);
      } catch {
        // Ignore downstream subscriber errors so workflow execution is never disrupted.
      }
    }
  }

  private createActiveRunEntry(workflowId: string, run: Run): ActiveRunEntry {
    const now = new Date().toISOString();
    const entry: ActiveRunEntry = {
      workflowId,
      run,
      status: "running",
      createdAt: now,
      updatedAt: now,
      lastActiveAt: Date.now(),
      stepStatuses: {},
      events: [],
      watchers: new Set(),
    };
    this.activeRuns.set(run.runId, entry);
    return entry;
  }

  private attachMastraWatch(entry: ActiveRunEntry): void {
    if (entry.unwatchMastra) return;
    entry.unwatchMastra = entry.run.watch((rawEvent: WorkflowStreamEvent) => {
      const envelope = this.normalizeStreamEvent(entry.workflowId, entry.run.runId, rawEvent);
      this.recordRunEvent(entry, envelope);
    });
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

  private async getOrRehydrateRunEntry(
    workflowId: string,
    runId: string,
  ): Promise<ActiveRunEntry> {
    this.sweepStaleActiveRuns();
    const existing = this.activeRuns.get(runId);
    if (existing) {
      existing.lastActiveAt = Date.now();
      return existing;
    }

    // Rehydrate suspended workflow run from Mastra's storage adapter after server restart
    const wf = this.resolveRegisteredWorkflow(workflowId);
    const wfStore = await this.mastra.getStorage()?.getStore("workflows");
    const snapshot = wfStore
      ? await wfStore.loadWorkflowSnapshot({
          workflowName: wf.id || workflowId,
          runId,
        })
      : null;
    if (!snapshot) {
      throw new Error(`Active workflow run "${runId}" not found for "${workflowId}"`);
    }
    const run = await wf.createRun({ runId });
    return this.createActiveRunEntry(workflowId, run);
  }

  /**
   * Subscribes to real-time `WorkflowStreamEventEnvelope` notifications for a run.
   * Replays buffered events (when `replay !== false`) before delivering live events.
   */
  watchWorkflowRun(
    runId: string,
    onEvent: (event: WorkflowStreamEventEnvelope) => void,
    options?: { replay?: boolean },
  ): () => void {
    const entry = this.activeRuns.get(runId);
    if (!entry) {
      throw new Error(`Workflow run "${runId}" not found`);
    }

    if (options?.replay !== false) {
      for (const evt of entry.events) {
        onEvent(evt);
      }
    }

    entry.watchers.add(onEvent);
    return () => {
      entry.watchers.delete(onEvent);
    };
  }

  getRunState(runId: string): WorkflowRunStateSummary | null {
    const entry = this.activeRuns.get(runId);
    if (!entry) return null;
    return {
      runId,
      workflowId: entry.workflowId,
      status: entry.status,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      eventCount: entry.events.length,
      stepStatuses: { ...entry.stepStatuses },
    };
  }

  listRuns(): WorkflowRunStateSummary[] {
    this.sweepStaleActiveRuns();
    return Array.from(this.activeRuns.entries()).map(([runId, entry]) => ({
      runId,
      workflowId: entry.workflowId,
      status: entry.status,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      eventCount: entry.events.length,
      stepStatuses: { ...entry.stepStatuses },
    }));
  }

  /**
   * Lists workflow runs directly from Mastra's persistent `workflows` storage
   * domain (`PostgresStore`) as the primary source of truth, supplemented by
   * any in-flight `activeRuns` not yet flushed to storage.
   */
  async listPersistedRuns(workflowId?: string, limit = 50): Promise<WorkflowRunStateSummary[]> {
    const merged = new Map<string, WorkflowRunStateSummary>();

    try {
      const wfStore = await this.mastra.getStorage()?.getStore("workflows");
      if (wfStore) {
        const stored = await wfStore.listWorkflowRuns({
          ...(workflowId ? { workflowName: workflowId } : {}),
          perPage: Math.min(Math.max(limit, 1), 100),
          page: 0,
        });
        for (const row of stored?.runs ?? []) {
          const snap =
            row.snapshot && typeof row.snapshot === "object"
              ? (row.snapshot as {
                  status?: string;
                  context?: Record<string, { status?: string }>;
                })
              : undefined;
          const stepStatuses: Record<string, string> = {};
          if (snap?.context && typeof snap.context === "object") {
            for (const [stepId, stepVal] of Object.entries(snap.context)) {
              if (stepVal && typeof stepVal.status === "string") {
                stepStatuses[stepId] = stepVal.status;
              }
            }
          }
          const createdAt =
            row.createdAt instanceof Date
              ? row.createdAt.toISOString()
              : typeof row.createdAt === "string"
                ? row.createdAt
                : new Date().toISOString();
          const updatedAt =
            row.updatedAt instanceof Date
              ? row.updatedAt.toISOString()
              : typeof row.updatedAt === "string"
                ? row.updatedAt
                : createdAt;
          merged.set(row.runId, {
            runId: row.runId,
            workflowId: row.workflowName,
            status: (snap?.status as WorkflowRunStateSummary["status"]) ?? "running",
            createdAt,
            updatedAt,
            eventCount: Object.keys(stepStatuses).length,
            stepStatuses,
          });
        }
      }
    } catch {
      // Storage may be unavailable in offline/mocked setups.
    }

    for (const run of this.listRuns()) {
      if (workflowId && run.workflowId !== workflowId) continue;
      if (!merged.has(run.runId)) {
        merged.set(run.runId, run);
      }
    }

    return Array.from(merged.values()).sort((a, b) =>
      b.updatedAt > a.updatedAt ? 1 : -1,
    );
  }

  /**
   * Returns run state for a specific `runId`, falling back to Mastra's persistent
   * `workflows` storage domain if not currently in memory.
   */
  async getPersistedRunState(
    runId: string,
    workflowId?: string,
  ): Promise<WorkflowRunStateSummary | null> {
    const live = this.getRunState(runId);
    if (live) return live;
    try {
      const wfStore = await this.mastra.getStorage()?.getStore("workflows");
      if (!wfStore) return null;
      const row = await wfStore.getWorkflowRunById({
        runId,
        ...(workflowId ? { workflowName: workflowId } : {}),
      });
      if (!row) return null;
      const snap =
        row.snapshot && typeof row.snapshot === "object"
          ? (row.snapshot as {
              status?: string;
              context?: Record<string, { status?: string }>;
            })
          : undefined;
      const stepStatuses: Record<string, string> = {};
      if (snap?.context && typeof snap.context === "object") {
        for (const [stepId, stepVal] of Object.entries(snap.context)) {
          if (stepVal && typeof stepVal.status === "string") {
            stepStatuses[stepId] = stepVal.status;
          }
        }
      }
      const createdAt =
        row.createdAt instanceof Date
          ? row.createdAt.toISOString()
          : typeof row.createdAt === "string"
            ? row.createdAt
            : new Date().toISOString();
      const updatedAt =
        row.updatedAt instanceof Date
          ? row.updatedAt.toISOString()
          : typeof row.updatedAt === "string"
            ? row.updatedAt
            : createdAt;
      return {
        runId: row.runId,
        workflowId: row.workflowName,
        status: (snap?.status as WorkflowRunStateSummary["status"]) ?? "running",
        createdAt,
        updatedAt,
        eventCount: Object.keys(stepStatuses).length,
        stepStatuses,
      };
    } catch {
      return null;
    }
  }

  /**
   * Starts a workflow synchronously (awaits completion or suspension) while
   * attaching `run.watch()` so external subscribers can observe live progress.
   */
  async startWorkflow(
    workflowId: string,
    inputData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    const wf = this.resolveRegisteredWorkflow(workflowId);
    this.sweepStaleActiveRuns();
    const run = await wf.createRun();
    const entry = this.createActiveRunEntry(workflowId, run);
    this.attachMastraWatch(entry);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let output: any;
    try {
      output = await run.start({ inputData: inputData as any });
    } catch (err) {
      entry.status = "failed";
      entry.unwatchMastra?.();
      entry.unwatchMastra = undefined;
      this.recordRunEvent(entry, {
        runId: run.runId,
        workflowId,
        type: "workflow-error",
        status: "failed",
        timestamp: new Date().toISOString(),
        payload: { message: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    const outcome = this.extractRunOutcome(workflowId, run.runId, output);
    entry.status = outcome.status;
    entry.lastActiveAt = Date.now();
    if (outcome.status !== "suspended") {
      entry.unwatchMastra?.();
      entry.unwatchMastra = undefined;
    }
    return outcome;
  }

  private wrapRunStreamOutput(
    workflowId: string,
    runId: string,
    entry: ActiveRunEntry,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runOutput: {
      fullStream: {
        getReader(): {
          read(): Promise<{ done: boolean; value?: any }>;
          releaseLock(): void;
        };
      };
      result: Promise<any>;
    },
  ): WorkflowRunStreamHandle {
    let resolveOutcome!: (outcome: WorkflowRunOutcome) => void;
    let rejectOutcome!: (err: unknown) => void;
    const resultPromise = new Promise<WorkflowRunOutcome>((resolveFn, rejectFn) => {
      resolveOutcome = resolveFn;
      rejectOutcome = rejectFn;
    });

    const self = this;
    async function* eventGenerator(): AsyncGenerator<WorkflowStreamEventEnvelope, void, unknown> {
      const reader = runOutput.fullStream.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const envelope = self.normalizeStreamEvent(workflowId, runId, value);
          self.recordRunEvent(entry, envelope);
          yield envelope;
        }
        const finalRaw = await runOutput.result;
        const outcome = self.extractRunOutcome(workflowId, runId, finalRaw);
        entry.status = outcome.status;
        entry.lastActiveAt = Date.now();
        resolveOutcome(outcome);
      } catch (err) {
        entry.status = "failed";
        const errEnvelope: WorkflowStreamEventEnvelope = {
          runId,
          workflowId,
          type: "workflow-error",
          status: "failed",
          timestamp: new Date().toISOString(),
          payload: { message: err instanceof Error ? err.message : String(err) },
        };
        self.recordRunEvent(entry, errEnvelope);
        yield errEnvelope;
        rejectOutcome(err);
      } finally {
        reader.releaseLock();
      }
    }

    return {
      runId,
      workflowId,
      stream: eventGenerator(),
      result: resultPromise,
    };
  }

  /**
   * Starts a workflow via Mastra's native `run.stream()` and yields real-time
   * `WorkflowStreamEventEnvelope` items while also notifying `watchWorkflowRun()` listeners.
   */
  async startWorkflowStream(
    workflowId: string,
    inputData: Record<string, unknown>,
  ): Promise<WorkflowRunStreamHandle> {
    const wf = this.resolveRegisteredWorkflow(workflowId);
    this.sweepStaleActiveRuns();
    const run = await wf.createRun();
    const entry = this.createActiveRunEntry(workflowId, run);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const runOutput = run.stream({ inputData: inputData as any, closeOnSuspend: true });
    return this.wrapRunStreamOutput(workflowId, run.runId, entry, runOutput);
  }

  /**
   * Resumes a suspended workflow synchronously while keeping `run.watch()` active.
   */
  async resumeWorkflow(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<WorkflowRunOutcome> {
    const entry = await this.getOrRehydrateRunEntry(workflowId, runId);
    this.attachMastraWatch(entry);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let output: any;
    try {
      output = await entry.run.resume({
        step: stepId,
        resumeData: resumeData as any,
      });
    } catch (err) {
      entry.status = "failed";
      entry.unwatchMastra?.();
      entry.unwatchMastra = undefined;
      this.recordRunEvent(entry, {
        runId,
        workflowId,
        type: "workflow-error",
        status: "failed",
        timestamp: new Date().toISOString(),
        payload: { message: err instanceof Error ? err.message : String(err) },
      });
      throw err;
    }

    const outcome = this.extractRunOutcome(workflowId, runId, output);
    entry.status = outcome.status;
    entry.lastActiveAt = Date.now();
    if (outcome.status !== "suspended") {
      entry.unwatchMastra?.();
      entry.unwatchMastra = undefined;
    }
    return outcome;
  }

  /**
   * Resumes a suspended workflow via Mastra's native `run.resumeStream()`.
   */
  async resumeWorkflowStream(
    workflowId: string,
    runId: string,
    stepId: string,
    resumeData: Record<string, unknown>,
  ): Promise<WorkflowRunStreamHandle> {
    const entry = await this.getOrRehydrateRunEntry(workflowId, runId);
    // Avoid duplicate events if a previous run.watch was attached
    entry.unwatchMastra?.();
    entry.unwatchMastra = undefined;

    const runOutput = entry.run.resumeStream({
      step: stepId,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      resumeData: resumeData as any,
    });
    return this.wrapRunStreamOutput(workflowId, runId, entry, runOutput);
  }

  /** Helper indicating whether a stream event represents a terminal state for SSE watch. */
  static isTerminalEvent(event: WorkflowStreamEventEnvelope): boolean {
    return TERMINAL_EVENT_TYPES.has(event.type);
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
      modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("local"),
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

    // Keep step id "save-to-notes" for full backward compatibility with clients & mastra-engine.ts
    const approvalGateStep = createStep({
      id: "save-to-notes",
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
        modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("local"),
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
      modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("cloud-fast"),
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
      modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]),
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
      modelTier: z.enum(["local", "cloud-fast", "cloud-reasoning"]).default("cloud-fast"),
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
