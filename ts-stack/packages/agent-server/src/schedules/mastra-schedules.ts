import type { Mastra } from "@mastra/core";
import {
  AGENT_SCHEDULE_PREFIX,
  defineSchedule,
  Schedules,
  WORKFLOW_SCHEDULE_PREFIX,
  type AgentSchedule,
  type AnySchedule,
  type CreateAgentScheduleInput,
  type CreateScheduleInput,
  type CreateWorkflowScheduleInput,
  type ListSchedulesFilter,
  type ScheduleHooks,
  type SchedulesConfig,
  type UpdateScheduleInput,
  type WorkflowSchedule,
} from "@mastra/core/schedules";
import type { CoreConfig } from "@matrix-agent/core-infra";
import type { MatrixTelemetry } from "../telemetry/mastra-telemetry.ts";

export {
  AGENT_SCHEDULE_PREFIX,
  WORKFLOW_SCHEDULE_PREFIX,
  Schedules,
  defineSchedule,
  type AgentSchedule,
  type WorkflowSchedule,
  type AnySchedule,
  type CreateScheduleInput,
  type CreateAgentScheduleInput,
  type CreateWorkflowScheduleInput,
  type UpdateScheduleInput,
  type ListSchedulesFilter,
};

export interface ScheduleLifecycleRecord {
  scheduleId: string;
  agentId: string;
  event: "prepare" | "finish" | "error" | "abort";
  timestamp: string;
  error?: string;
}

export interface MatrixSchedulesEngineDeps {
  mastra: Mastra;
  config: CoreConfig;
  telemetry?: MatrixTelemetry;
  lifecycleLog?: ScheduleLifecycleRecord[];
}

const MAX_LIFECYCLE_RECORDS = 100;

/**
 * Builds the `schedules` lifecycle-hook configuration passed to `new Mastra({ schedules })`.
 * Captures every agent-schedule fire (`onPrepare`, `onFinish`, `onError`, `onAbort`)
 * into a shared ring buffer and optional telemetry spans.
 */
export function createMatrixSchedulesConfig(deps?: {
  telemetry?: MatrixTelemetry;
  lifecycleLog?: ScheduleLifecycleRecord[];
}): {
  schedulesConfig: SchedulesConfig<Mastra>;
  lifecycleLog: ScheduleLifecycleRecord[];
} {
  const lifecycleLog = deps?.lifecycleLog ?? [];
  const push = (record: ScheduleLifecycleRecord) => {
    lifecycleLog.push(record);
    while (lifecycleLog.length > MAX_LIFECYCLE_RECORDS) {
      lifecycleLog.shift();
    }
  };

  const hooks: ScheduleHooks<Mastra> = {
    prepare: async (ctx) => {
      push({
        scheduleId: ctx.schedule.id,
        agentId: ctx.agentId,
        event: "prepare",
        timestamp: new Date().toISOString(),
      });
      return undefined;
    },
    onFinish: async (ctx) => {
      push({
        scheduleId: ctx.schedule.id,
        agentId: ctx.agentId,
        event: "finish",
        timestamp: new Date().toISOString(),
      });
      if (deps?.telemetry) {
        await deps.telemetry.withSpan(
          "mastra.schedule.finish",
          { scheduleId: ctx.schedule.id, agentId: ctx.agentId },
          async () => {},
        );
      }
    },
    onError: async (ctx) => {
      const message = ctx.error instanceof Error ? ctx.error.message : String(ctx.error);
      push({
        scheduleId: ctx.schedule.id,
        agentId: ctx.agentId,
        event: "error",
        timestamp: new Date().toISOString(),
        error: message,
      });
      if (deps?.telemetry) {
        await deps.telemetry.withSpan(
          "mastra.schedule.error",
          { scheduleId: ctx.schedule.id, agentId: ctx.agentId, error: message },
          async () => {},
        );
      }
    },
    onAbort: async (ctx) => {
      push({
        scheduleId: ctx.schedule.id,
        agentId: ctx.agentId,
        event: "abort",
        timestamp: new Date().toISOString(),
      });
    },
  };

  return {
    schedulesConfig: hooks,
    lifecycleLog,
  };
}

/**
 * Schedules Engine wrapping Mastra's native `@mastra/core/schedules` (`mastra.schedules`)
 * and cron scheduler (`mastra.getScheduler()`).
 */
export class MatrixSchedulesEngine {
  private readonly mastra: Mastra;
  private readonly config: CoreConfig;
  private readonly telemetry?: MatrixTelemetry;
  private readonly lifecycleLog: ScheduleLifecycleRecord[];

  constructor(deps: MatrixSchedulesEngineDeps) {
    this.mastra = deps.mastra;
    this.config = deps.config;
    this.telemetry = deps.telemetry;
    this.lifecycleLog = deps.lifecycleLog ?? [];
  }

  /** Returns the underlying `@mastra/core/schedules` `Schedules` service. */
  getService(): Schedules {
    return this.mastra.schedules;
  }

  async createAgentSchedule(input: CreateAgentScheduleInput): Promise<AgentSchedule> {
    const schedule = await this.mastra.schedules.create({
      timezone: this.config.MASTRA_SCHEDULER_TIMEZONE,
      ...input,
    });
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.schedule.create",
        {
          scheduleId: schedule.id,
          targetType: "agent",
          agentId: schedule.agentId,
          ...(schedule.cron ? { cron: schedule.cron } : {}),
        },
        async () => {},
      );
    }
    return schedule;
  }

  async createWorkflowSchedule(input: CreateWorkflowScheduleInput): Promise<WorkflowSchedule> {
    const schedule = await this.mastra.schedules.create({
      timezone: this.config.MASTRA_SCHEDULER_TIMEZONE,
      ...input,
    });
    if (this.telemetry) {
      await this.telemetry.withSpan(
        "mastra.schedule.create",
        {
          scheduleId: schedule.id,
          targetType: "workflow",
          workflowId: schedule.workflowId,
          ...(schedule.cron ? { cron: schedule.cron } : {}),
        },
        async () => {},
      );
    }
    return schedule;
  }

  async create(input: CreateScheduleInput): Promise<AnySchedule> {
    if ("agentId" in input && input.agentId) {
      return this.createAgentSchedule(input);
    }
    return this.createWorkflowSchedule(input as CreateWorkflowScheduleInput);
  }

  async get(id: string): Promise<AnySchedule | null> {
    return this.mastra.schedules.get(id);
  }

  async list(filter?: ListSchedulesFilter): Promise<AnySchedule[]> {
    return this.mastra.schedules.list(filter);
  }

  async update(id: string, patch: UpdateScheduleInput): Promise<AnySchedule> {
    return this.mastra.schedules.update(id, patch);
  }

  async pause(id: string): Promise<AnySchedule> {
    return this.mastra.schedules.pause(id);
  }

  async resume(id: string): Promise<AnySchedule> {
    return this.mastra.schedules.resume(id);
  }

  async delete(id: string): Promise<void> {
    await this.mastra.schedules.delete(id);
  }

  async triggerNow(id: string) {
    return this.mastra.schedules.run(id);
  }

  getLifecycleHistory(limit = 50): ScheduleLifecycleRecord[] {
    return this.lifecycleLog.slice(-Math.max(1, limit));
  }

  getStatus() {
    return {
      engine: "@mastra/core/schedules",
      enabled: this.config.MASTRA_SCHEDULER_ENABLED,
      pollIntervalMs: this.config.MASTRA_SCHEDULER_POLL_INTERVAL_MS,
      defaultTimezone: this.config.MASTRA_SCHEDULER_TIMEZONE,
      lifecycleEventsRecorded: this.lifecycleLog.length,
    };
  }
}
