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
 * Native gap: `@mastra/core/schedules` exposes lifecycle hooks but no product-facing
 * bounded activity feed, so this hooks adapter keeps a small ring buffer for Matrix
 * diagnostics. Schedule CRUD/pause/resume/run uses `mastra.schedules` directly.
 */
export function createMatrixSchedulesConfig(deps?: { lifecycleLog?: ScheduleLifecycleRecord[] }): {
  schedulesConfig: SchedulesConfig<Mastra>;
  lifecycleLog: ScheduleLifecycleRecord[];
} {
  const lifecycleLog = deps?.lifecycleLog ?? [];
  const record = (
    ctx: { schedule: { id: string }; agentId: string },
    event: ScheduleLifecycleRecord["event"],
    error?: string,
  ) => {
    lifecycleLog.push({
      scheduleId: ctx.schedule.id,
      agentId: ctx.agentId,
      event,
      timestamp: new Date().toISOString(),
      ...(error !== undefined ? { error } : {}),
    });
    while (lifecycleLog.length > MAX_LIFECYCLE_RECORDS) {
      lifecycleLog.shift();
    }
  };

  const hooks: ScheduleHooks<Mastra> = {
    prepare: async (ctx) => {
      record(ctx, "prepare");
      return undefined;
    },
    onFinish: async (ctx) => {
      record(ctx, "finish");
    },
    onError: async (ctx) => {
      record(ctx, "error", ctx.error instanceof Error ? ctx.error.message : String(ctx.error));
    },
    onAbort: async (ctx) => {
      record(ctx, "abort");
    },
  };

  return {
    schedulesConfig: hooks,
    lifecycleLog,
  };
}
