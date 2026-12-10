import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { LogLevel } from "@mastra/core/logger";
import type { MatrixA2AHub } from "../a2a/mastra-a2a.ts";
import type { MatrixMastraAuthProvider } from "../auth/mastra-auth.ts";
import type { MatrixBackgroundTasksEngine } from "../background-tasks/mastra-background-tasks.ts";
import type { MatrixChannelsEngine } from "../channels/mastra-channels.ts";
import type { MatrixDatasetsEngine } from "../datasets/mastra-datasets.ts";
import type { MatrixMastraLoggerBundle } from "../logger/mastra-logger.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixSchedulesEngine } from "../schedules/mastra-schedules.ts";
import type { MatrixEventedWorkflowsEngine } from "../workflows/mastra-evented-workflows.ts";

const CreateDatasetRequestSchema = z.object({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  targetType: z.enum(["agent", "workflow", "scorer"]).optional(),
  targetIds: z.array(z.string().trim().min(1)).optional(),
  scorerIds: z.array(z.string().trim().min(1)).optional(),
  metadata: z.record(z.unknown()).optional(),
  items: z
    .array(
      z.object({
        input: z.unknown(),
        groundTruth: z.unknown().optional(),
        metadata: z.record(z.unknown()).optional(),
      }),
    )
    .optional(),
});

const AddDatasetItemsRequestSchema = z.object({
  items: z
    .array(
      z.object({
        input: z.unknown(),
        groundTruth: z.unknown().optional(),
        metadata: z.record(z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(500),
});

const ImportJsonlRequestSchema = z.object({
  rawJsonl: z.string().min(1),
});

const RunExperimentRequestSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().max(2000).optional(),
  targetType: z.enum(["agent", "workflow", "scorer"]),
  targetId: z.string().trim().min(1),
  scorerIds: z.array(z.string().trim().min(1)).optional(),
  version: z.number().int().positive().optional(),
  maxConcurrency: z.number().int().min(1).max(20).optional(),
  itemTimeout: z.number().int().positive().optional(),
  async: z.boolean().optional(),
  durable: z.boolean().optional(),
  metadata: z.record(z.unknown()).optional(),
});

const RunJsonlExperimentRequestSchema = z.object({
  datasetName: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  rawJsonl: z.string().min(1),
  targetType: z.enum(["agent", "workflow", "scorer"]),
  targetId: z.string().trim().min(1),
  scorerIds: z.array(z.string().trim().min(1)).optional(),
  experimentName: z.string().trim().min(1).optional(),
  maxConcurrency: z.number().int().min(1).max(20).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const CompareExperimentsRequestSchema = z.object({
  experimentIds: z.array(z.string().trim().min(1)).min(2).max(20),
  baselineId: z.string().trim().min(1).optional(),
});

const CreateScheduleRequestSchema = z.union([
  z.object({
    id: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1),
    prompt: z.string().min(1),
    cron: z.string().trim().min(1).optional(),
    runAt: z.union([z.number(), z.string()]).optional(),
    endAt: z.union([z.number(), z.string()]).optional(),
    timezone: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).optional(),
    threadId: z.string().trim().min(1).optional(),
    resourceId: z.string().trim().min(1).optional(),
    status: z.enum(["active", "paused"]).optional(),
    metadata: z.record(z.unknown()).optional(),
  }),
  z.object({
    id: z.string().trim().min(1).optional(),
    workflowId: z.string().trim().min(1),
    cron: z.string().trim().min(1).optional(),
    runAt: z.union([z.number(), z.string()]).optional(),
    endAt: z.union([z.number(), z.string()]).optional(),
    timezone: z.string().trim().min(1).optional(),
    inputData: z.unknown().optional(),
    resourceId: z.string().trim().min(1).optional(),
    status: z.enum(["active", "paused"]).optional(),
    metadata: z.record(z.unknown()).optional(),
  }),
]);

const EnqueueBackgroundTaskRequestSchema = z.object({
  toolName: z.string().trim().min(1),
  args: z.record(z.unknown()).default({}),
  agentId: z.string().trim().min(1).optional(),
  threadId: z.string().trim().min(1).optional(),
  resourceId: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(0).optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
  metadata: z.record(z.unknown()).optional(),
});

const RegisterA2APeerRequestSchema = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200).optional(),
  url: z.string().url(),
  protocolVersion: z.enum(["0.3", "1.0"]).optional(),
  headers: z.record(z.string()).optional(),
});

export interface MastraExtendedRoutesDeps {
  memoryEngine?: MatrixMemoryEngine;
  datasetsEngine?: MatrixDatasetsEngine;
  schedulesEngine?: MatrixSchedulesEngine;
  backgroundTasksEngine?: MatrixBackgroundTasksEngine;
  eventedWorkflowsEngine?: MatrixEventedWorkflowsEngine;
  channelsEngine?: MatrixChannelsEngine;
  authProvider?: MatrixMastraAuthProvider;
  loggerBundle?: MatrixMastraLoggerBundle;
  a2aHub?: MatrixA2AHub;
}

/**
 * Registers REST & JSON-RPC routes for:
 * - Observational Memory (`@mastra/core/memory/om-events`)
 * - Datasets & Experiments (`@mastra/core/datasets`)
 * - Schedules (`@mastra/core/schedules`)
 * - Background Tasks (`@mastra/core/background-tasks`)
 * - Evented Workflows (`@mastra/core/workflows/evented`)
 * - Channels (`@mastra/core/channels`)
 * - Mastra Auth & Logger (`@mastra/core/auth`, `@mastra/core/logger`)
 * - A2A Protocol Server & Client (`@mastra/core/a2a`)
 */
export function registerMastraExtendedRoutes(
  app: Hono,
  deps: MastraExtendedRoutesDeps,
): void {
  // ---------------------------------------------------------------------------
  // 1. Observational Memory (@mastra/core/memory/om-events)
  // ---------------------------------------------------------------------------
  if (deps.memoryEngine) {
    const memory = deps.memoryEngine;

    app.get("/api/v1/memory/om/status", (c) => {
      const threadId = c.req.query("threadId") || undefined;
      return c.json({
        config: memory.getStatus().observationalMemory,
        snapshot: memory.getObservationalMemorySnapshot(threadId),
      });
    });

    app.get("/api/v1/memory/om/events", (c) => {
      const threadId = c.req.query("threadId") || undefined;
      const limitRaw = Number(c.req.query("limit") ?? 50);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(256, limitRaw) : 50;
      return c.json({
        events: memory.omEvents.getRecentEvents({ threadId, limit }),
      });
    });

    app.post("/api/v1/memory/om/events/ingest", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        chunk?: unknown;
        threadId?: string;
      } | null;
      if (!body || !body.chunk) {
        return c.json({ error: "Missing required field: chunk" }, 400);
      }
      const translated = memory.processOmStreamChunk(body.chunk, body.threadId);
      if (!translated) {
        return c.json({ translated: false, event: null }, 200);
      }
      return c.json({ translated: true, event: translated }, 201);
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Datasets & Experiments (@mastra/core/datasets)
  // ---------------------------------------------------------------------------
  if (deps.datasetsEngine) {
    const datasets = deps.datasetsEngine;

    app.get("/api/v1/datasets/status", (c) => c.json(datasets.getStatus()));

    app.get("/api/v1/datasets", async (c) => {
      const name = c.req.query("name") || undefined;
      const page = c.req.query("page") ? Number(c.req.query("page")) : undefined;
      const perPage = c.req.query("perPage") ? Number(c.req.query("perPage")) : undefined;
      const result = await datasets.listDatasets({ name, page, perPage });
      return c.json(result);
    });

    app.post("/api/v1/datasets", async (c) => {
      const parsed = CreateDatasetRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const { items: rawItems, ...rest } = parsed.data;
      const items = rawItems?.map((item) => ({
        input: item.input ?? null,
        ...(item.groundTruth !== undefined ? { groundTruth: item.groundTruth } : {}),
        ...(item.metadata ? { metadata: item.metadata } : {}),
      }));
      const created = await datasets.createDataset({
        ...rest,
        ...(items ? { items } : {}),
      });
      return c.json(created, 201);
    });

    app.post("/api/v1/datasets/jsonl-experiment", async (c) => {
      const parsed = RunJsonlExperimentRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const result = await datasets.runJsonlExperiment(parsed.data);
        return c.json(result, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/datasets/experiments/compare", async (c) => {
      const parsed = CompareExperimentsRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const comparison = await datasets.compareExperiments(parsed.data);
        return c.json(comparison);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.get("/api/v1/datasets/experiments/:experimentId", async (c) => {
      const exp = await datasets.getExperiment(c.req.param("experimentId"));
      if (!exp) return c.json({ error: "Experiment not found" }, 404);
      return c.json(exp);
    });

    app.delete("/api/v1/datasets/experiments/:experimentId", async (c) => {
      await datasets.deleteExperiment(c.req.param("experimentId"));
      return c.json({ deleted: true });
    });

    app.get("/api/v1/datasets/:id", async (c) => {
      try {
        const dataset = await datasets.getDataset(c.req.param("id"));
        return c.json(dataset);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : "Dataset not found" }, 404);
      }
    });

    app.patch("/api/v1/datasets/:id", async (c) => {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) return c.json({ error: "Invalid JSON body" }, 400);
      try {
        const updated = await datasets.updateDataset(c.req.param("id"), body);
        return c.json(updated);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.delete("/api/v1/datasets/:id", async (c) => {
      await datasets.deleteDataset(c.req.param("id"));
      return c.json({ deleted: true });
    });

    app.get("/api/v1/datasets/:id/items", async (c) => {
      try {
        const version = c.req.query("version") ? Number(c.req.query("version")) : undefined;
        const page = c.req.query("page") ? Number(c.req.query("page")) : undefined;
        const perPage = c.req.query("perPage") ? Number(c.req.query("perPage")) : undefined;
        const search = c.req.query("search") || undefined;
        const result = await datasets.listItems(c.req.param("id"), {
          version,
          page,
          perPage,
          search,
        });
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });

    app.post("/api/v1/datasets/:id/items", async (c) => {
      const parsed = AddDatasetItemsRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const normalizedItems = parsed.data.items.map((item) => ({
          input: item.input ?? null,
          ...(item.groundTruth !== undefined ? { groundTruth: item.groundTruth } : {}),
          ...(item.metadata ? { metadata: item.metadata } : {}),
        }));
        const items = await datasets.addItems(c.req.param("id"), normalizedItems);
        return c.json({ items, count: items.length }, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/datasets/:id/import-jsonl", async (c) => {
      const parsed = ImportJsonlRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const result = await datasets.importJsonl(c.req.param("id"), parsed.data.rawJsonl);
        return c.json(result, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.delete("/api/v1/datasets/:id/items/:itemId", async (c) => {
      await datasets.deleteItem(c.req.param("id"), c.req.param("itemId"));
      return c.json({ deleted: true });
    });

    app.get("/api/v1/datasets/:id/versions", async (c) => {
      try {
        const versions = await datasets.listVersions(c.req.param("id"));
        return c.json(versions);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });

    app.get("/api/v1/datasets/:id/snapshot", async (c) => {
      try {
        const snapshot = await datasets.createSnapshot(c.req.param("id"));
        return c.json(snapshot);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });

    app.get("/api/v1/datasets/:id/experiments", async (c) => {
      try {
        const list = await datasets.listExperiments(c.req.param("id"));
        return c.json(list);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });

    app.post("/api/v1/datasets/:id/experiments", async (c) => {
      const parsed = RunExperimentRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const result = await datasets.runExperiment({
          datasetId: c.req.param("id"),
          ...parsed.data,
        });
        return c.json(result, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.get("/api/v1/datasets/:id/experiments/:experimentId/results", async (c) => {
      try {
        const results = await datasets.listExperimentResults(
          c.req.param("id"),
          c.req.param("experimentId"),
        );
        return c.json(results);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Schedules (@mastra/core/schedules)
  // ---------------------------------------------------------------------------
  if (deps.schedulesEngine) {
    const schedules = deps.schedulesEngine;

    app.get("/api/v1/schedules/status", (c) =>
      c.json({
        ...schedules.getStatus(),
        recentLifecycle: schedules.getLifecycleHistory(20),
      }),
    );

    app.get("/api/v1/schedules", async (c) => {
      const agentId = c.req.query("agentId") || undefined;
      const workflowId = c.req.query("workflowId") || undefined;
      const list = await schedules.list({ agentId, workflowId });
      return c.json({ schedules: list });
    });

    app.post("/api/v1/schedules", async (c) => {
      const parsed = CreateScheduleRequestSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const data = parsed.data;
        const { runAt, endAt, ...rest } = data;
        const normalized = {
          ...rest,
          ...(runAt !== undefined ? { runAt: new Date(runAt) } : {}),
          ...(endAt !== undefined ? { endAt: new Date(endAt) } : {}),
        };
        const created = await schedules.create(normalized);
        return c.json(created, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.get("/api/v1/schedules/:id", async (c) => {
      const item = await schedules.get(c.req.param("id"));
      if (!item) return c.json({ error: "Schedule not found" }, 404);
      return c.json(item);
    });

    app.patch("/api/v1/schedules/:id", async (c) => {
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body) return c.json({ error: "Invalid JSON body" }, 400);
      try {
        const updated = await schedules.update(c.req.param("id"), body);
        return c.json(updated);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/schedules/:id/pause", async (c) => {
      try {
        return c.json(await schedules.pause(c.req.param("id")));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/schedules/:id/resume", async (c) => {
      try {
        return c.json(await schedules.resume(c.req.param("id")));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/schedules/:id/run", async (c) => {
      try {
        return c.json(await schedules.triggerNow(c.req.param("id")));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.delete("/api/v1/schedules/:id", async (c) => {
      await schedules.delete(c.req.param("id"));
      return c.json({ deleted: true });
    });
  }

  // ---------------------------------------------------------------------------
  // 4. Background Tasks (@mastra/core/background-tasks)
  // ---------------------------------------------------------------------------
  if (deps.backgroundTasksEngine) {
    const bg = deps.backgroundTasksEngine;

    app.get("/api/v1/background-tasks/status", (c) => c.json(bg.getStatus()));

    app.get("/api/v1/background-tasks", async (c) => {
      const agentId = c.req.query("agentId") || undefined;
      const status = c.req.query("status") as
        | "pending"
        | "running"
        | "suspended"
        | "completed"
        | "failed"
        | "cancelled"
        | "timed_out"
        | undefined;
      const result = await bg.listTasks({
        ...(agentId ? { agentId } : {}),
        ...(status ? { status } : {}),
      });
      return c.json(result);
    });

    app.post("/api/v1/background-tasks", async (c) => {
      const parsed = EnqueueBackgroundTaskRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const result = await bg.enqueue(parsed.data);
        return c.json(result, 202);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.get("/api/v1/background-tasks/stream", async (c) => {
      const agentId = c.req.query("agentId") || undefined;
      const eventStream = await bg.streamEvents(agentId ? { agentId } : undefined);
      return streamSSE(c, async (stream) => {
        const reader = eventStream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            await stream.writeSSE({
              event: "background-task",
              data: JSON.stringify(value),
            });
          }
        } finally {
          reader.releaseLock();
          await eventStream.cancel().catch(() => {});
        }
      });
    });

    app.get("/api/v1/background-tasks/:id", async (c) => {
      const task = await bg.getTask(c.req.param("id"));
      if (!task) return c.json({ error: "Background task not found" }, 404);
      return c.json(task);
    });

    app.post("/api/v1/background-tasks/:id/cancel", async (c) => {
      try {
        await bg.cancel(c.req.param("id"));
        return c.json({ cancelled: true });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/background-tasks/:id/resume", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { resumeData?: unknown };
      try {
        const task = await bg.resume(c.req.param("id"), body.resumeData);
        return c.json(task);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/background-tasks/:id/restart", async (c) => {
      try {
        const task = await bg.restart(c.req.param("id"));
        return c.json(task);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 5. Evented Workflows (@mastra/core/workflows/evented)
  // ---------------------------------------------------------------------------
  if (deps.eventedWorkflowsEngine) {
    const evented = deps.eventedWorkflowsEngine;

    app.get("/api/v1/workflows/evented", (c) => c.json(evented.getStatus()));

    app.post("/api/v1/workflows/evented/:id/start", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        inputData?: Record<string, unknown>;
        runId?: string;
        resourceId?: string;
      };
      try {
        const outcome = await evented.start(
          c.req.param("id"),
          body.inputData ?? (body as Record<string, unknown>),
          { runId: body.runId, resourceId: body.resourceId },
        );
        return c.json(outcome);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Channels (@mastra/core/channels)
  // ---------------------------------------------------------------------------
  if (deps.channelsEngine) {
    const channels = deps.channelsEngine;

    app.get("/api/v1/channels", (c) => c.json(channels.getStatus()));

    app.get("/api/v1/channels/installations", async (c) => {
      const providerId = c.req.query("providerId") || undefined;
      return c.json({
        installations: await channels.listInstallations(providerId),
      });
    });

    app.post("/api/v1/channels/:providerId/connect", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        agentId?: string;
        options?: Record<string, unknown>;
      } | null;
      if (!body?.agentId) {
        return c.json({ error: "Missing required field: agentId" }, 400);
      }
      try {
        const result = await channels.connectAgent(
          c.req.param("providerId"),
          body.agentId,
          body.options,
        );
        return c.json(result, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.delete("/api/v1/channels/:providerId/connect/:agentId", async (c) => {
      try {
        await channels.disconnectAgent(c.req.param("providerId"), c.req.param("agentId"));
        return c.json({ disconnected: true });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/channels/:providerId/dispatch", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        agentId?: string;
        threadId?: string;
        userId?: string;
        text?: string;
        metadata?: Record<string, unknown>;
      } | null;
      if (!body?.agentId || !body.text) {
        return c.json({ error: "Missing required fields: agentId, text" }, 400);
      }
      try {
        const result = await channels.dispatchMessage({
          channelId: c.req.param("providerId"),
          agentId: body.agentId,
          threadId: body.threadId ?? `channel:${c.req.param("providerId")}:${body.agentId}`,
          userId: body.userId,
          text: body.text,
          metadata: body.metadata,
        });
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 7. Mastra Auth & Logger (@mastra/core/auth, @mastra/core/logger)
  // ---------------------------------------------------------------------------
  if (deps.authProvider) {
    const auth = deps.authProvider;

    app.get("/api/v1/mastra/auth/status", (c) => c.json(auth.getStatus()));

    app.post("/api/v1/mastra/auth/verify", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { token?: string };
      const token = body.token ?? c.req.header("Authorization") ?? "";
      const user = await auth.authenticateToken(token, c.req.raw);
      if (!user) {
        return c.json({ authenticated: false, authorized: false, user: null }, 401);
      }
      const authorized = auth.authorizeUser(user, c.req.raw);
      return c.json({
        authenticated: true,
        authorized,
        user: auth.toMastraUser(user),
        resourceId: auth.mapUserToResourceId(user),
      });
    });
  }

  if (deps.loggerBundle) {
    const loggerBundle = deps.loggerBundle;

    app.get("/api/v1/mastra/logs/status", (c) => c.json(loggerBundle.getStatus()));

    app.get("/api/v1/mastra/logs", async (c) => {
      const runId = c.req.query("runId") || undefined;
      const levelRaw = c.req.query("level")?.toLowerCase();
      const logLevel =
        levelRaw === "debug"
          ? LogLevel.DEBUG
          : levelRaw === "info"
            ? LogLevel.INFO
            : levelRaw === "warn"
              ? LogLevel.WARN
              : levelRaw === "error"
                ? LogLevel.ERROR
                : undefined;
      const page = c.req.query("page") ? Number(c.req.query("page")) : 1;
      const perPage = c.req.query("perPage") ? Number(c.req.query("perPage")) : 50;

      const result = runId
        ? await loggerBundle.transport.listLogsByRunId({ runId, logLevel, page, perPage })
        : await loggerBundle.transport.listLogs({ logLevel, page, perPage });
      return c.json(result);
    });
  }

  // ---------------------------------------------------------------------------
  // 8. A2A Protocol Server & Client (@mastra/core/a2a)
  // ---------------------------------------------------------------------------
  if (deps.a2aHub) {
    const a2a = deps.a2aHub;

    const serveRootCard = (c: Context) => {
      const card = a2a.buildAgentCard();
      if (!card) return c.json({ error: "No A2A agents registered" }, 404);
      return c.json(card);
    };
    app.get("/.well-known/agent.json", serveRootCard);
    app.get("/.well-known/agent-card.json", serveRootCard);

    app.get("/api/v1/a2a/status", (c) => c.json(a2a.getStatus()));
    app.get("/api/v1/a2a/agents", (c) => c.json({ agents: a2a.listExposedAgents() }));

    app.get("/api/v1/a2a/tasks", (c) => {
      const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 50;
      return c.json({ tasks: a2a.listTasks(limit) });
    });

    app.get("/api/v1/a2a/tasks/:taskId", (c) => {
      const task = a2a.getTask(c.req.param("taskId"));
      if (!task) return c.json({ error: "A2A task not found" }, 404);
      return c.json(task);
    });

    app.get("/api/v1/a2a/peers", (c) => c.json({ peers: a2a.listPeers() }));

    app.post("/api/v1/a2a/peers", async (c) => {
      const parsed = RegisterA2APeerRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const peer = a2a.registerPeer(parsed.data);
      return c.json(peer, 201);
    });

    app.delete("/api/v1/a2a/peers/:peerId", (c) => {
      const deleted = a2a.unregisterPeer(c.req.param("peerId"));
      return c.json({ deleted });
    });

    app.get("/api/v1/a2a/peers/:peerId/card", async (c) => {
      const forceRefresh = c.req.query("refresh") === "true";
      try {
        const card = await a2a.discoverPeerCard(c.req.param("peerId"), forceRefresh);
        return c.json(card);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post("/api/v1/a2a/peers/:peerId/send", async (c) => {
      const body = (await c.req.json().catch(() => null)) as { prompt?: string } | null;
      if (!body?.prompt || typeof body.prompt !== "string") {
        return c.json({ error: "Missing required field: prompt" }, 400);
      }
      try {
        const result = await a2a.sendToPeer(c.req.param("peerId"), body.prompt);
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.get("/api/v1/a2a/:agentId/.well-known/agent.json", (c) => {
      const card = a2a.buildAgentCard(c.req.param("agentId"));
      if (!card) return c.json({ error: "Agent not found" }, 404);
      return c.json(card);
    });

    app.post("/api/v1/a2a/:agentId", async (c) => {
      const agentId = c.req.param("agentId");
      const payload = (await c.req.json().catch(() => null)) as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      } | null;

      if (payload?.method === "message/stream" || payload?.method === "tasks/sendSubscribe") {
        return streamSSE(c, async (stream) => {
          for await (const event of a2a.streamMessage(agentId, {
            id: payload.id ?? null,
            message: payload.params?.message as Parameters<typeof a2a.streamMessage>[1]["message"],
            taskId: typeof payload.params?.id === "string" ? payload.params.id : undefined,
          })) {
            await stream.writeSSE({
              data: JSON.stringify(event),
            });
          }
        });
      }

      const response = await a2a.handleJsonRpc(agentId, payload);
      return c.json(response);
    });
  }
}
