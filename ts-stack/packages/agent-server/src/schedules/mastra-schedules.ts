import type { Mastra } from "@mastra/core";
import type { ScheduleHooks, SchedulesConfig } from "@mastra/core/schedules";

export interface ScheduleLifecycleRecord {
  scheduleId: string;
  agentId: string;
  event: "prepare" | "finish" | "error" | "abort";
  timestamp: string;
  error?: string;
}

const MAX_LIFECYCLE_RECORDS = 100;

/**
 * Builds the `schedules` lifecycle-hook configuration passed to `new Mastra({ schedules })`.
 * Captures every agent-schedule fire (`onPrepare`, `onFinish`, `onError`, `onAbort`)
 * into a shared ring buffer. Schedule CRUD/pause/resume/run uses `mastra.schedules` directly.
 */
export function createMatrixSchedulesConfig(deps?: {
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
