import type { Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import type { MatrixA2AHub } from "../a2a/mastra-a2a.ts";
import type { MatrixMastraAuthProvider } from "../auth/mastra-auth.ts";
import type { MatrixBackgroundTasksEngine } from "../background-tasks/mastra-background-tasks.ts";
import type { MatrixChannelsEngine } from "../channels/mastra-channels.ts";
import type { MatrixDatasetsEngine } from "../datasets/mastra-datasets.ts";
import type { MatrixDurableLoopEngine } from "../durable/mastra-durable-loop.ts";
import type { MatrixMastraHarnessEngine } from "../harness/mastra-harness.ts";
import type { MatrixMastraLoggerBundle } from "../logger/mastra-logger.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixOrchestrationEngine } from "../orchestration/mastra-orchestration.ts";
import type { MatrixSchedulesEngine } from "../schedules/mastra-schedules.ts";
import type { MatrixSemanticEngine } from "../semantic/mastra-semantic.ts";
import type { MatrixEventedWorkflowsEngine } from "../workflows/mastra-evented-workflows.ts";
import type { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";

const CompareExperimentsRequestSchema = z.object({
  experimentIds: z.array(z.string().trim().min(1)).min(2).max(20),
  baselineId: z.string().trim().min(1).optional(),
});

const EnqueueBackgroundTaskRequestSchema = z.object({
  toolName: z.string().trim().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  agentId: z.string().trim().min(1).optional(),
  threadId: z.string().trim().min(1).optional(),
  resourceId: z.string().trim().min(1).optional(),
  timeoutMs: z.number().int().min(0).optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const RegisterA2APeerRequestSchema = z.object({
  id: z.string().trim().min(1).max(100),
  name: z.string().trim().min(1).max(200).optional(),
  url: z.string().url(),
  protocolVersion: z.enum(["0.3", "1.0"]).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

const OmEventIngestRequestSchema = z.object({
  chunk: z.unknown().refine((value) => value !== undefined && value !== null, {
    message: "Missing required field: chunk",
  }),
  threadId: z.string().trim().min(1).optional(),
});

const AuthVerifyRequestSchema = z.object({
  token: z.string().optional(),
});

const PromptRequestSchema = z.object({
  prompt: z.string().trim().min(1),
});

const EmitSignalRequestSchema = z.object({
  source: z.string().trim().min(1),
  content: z.string().trim().min(1),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const CreateNotificationRequestSchema = z.object({
  threadId: z.string().trim().min(1),
  resourceId: z.string().trim().min(1).optional(),
  content: z.string().trim().min(1),
  scheduledAt: z.string().trim().min(1).optional(),
});

const WorkflowPreflightRequestSchema = z.record(z.string(), z.unknown());

const PredicateEvaluateRequestSchema = z.object({
  predicate: z.unknown().refine((value) => value !== undefined && value !== null, {
    message: "Missing required field: predicate",
  }),
  context: z.record(z.string(), z.unknown()).default({}),
  allowedRoots: z.array(z.string()).optional(),
});

const HarnessSessionRequestSchema = z.object({
  sessionId: z.string().trim().min(1),
  resourceId: z.string().trim().min(1).optional(),
  threadId: z.string().trim().min(1).optional(),
  modeId: z.enum(["chat", "plan"]).optional(),
});

const HarnessModeRequestSchema = z.object({
  modeId: z.enum(["chat", "plan"]),
});

const BrowserNavigateRequestSchema = z.object({
  url: z.string().trim().min(1),
  title: z.string().optional(),
  threadId: z.string().optional(),
  openInHost: z.boolean().optional(),
  browserApp: z.string().optional(),
});

const BrowserCloseRequestSchema = z.object({
  threadId: z.string().optional(),
});

function parseQueryLimit(raw: string | undefined, fallback = 50, max?: number): number {
  const value = z.coerce.number().int().positive().safeParse(raw ?? fallback);
  if (!value.success) return fallback;
  return max ? Math.min(max, value.data) : value.data;
}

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
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
  durableLoopEngine?: MatrixDurableLoopEngine;
  orchestrationEngine?: MatrixOrchestrationEngine;
  semanticEngine?: MatrixSemanticEngine;
  harnessEngine?: MatrixMastraHarnessEngine;
}

/**
 * Registers Matrix-specific REST routes for:
 * - Observational Memory (`@mastra/core/memory/om-events`)
 * - Datasets & Experiments extras (`@mastra/core/datasets`)
 * - Schedules status & lifecycle (`@mastra/core/schedules`)
 * - Background Tasks enqueue/cancel/restart (`@mastra/core/background-tasks`)
 * - Evented Workflows (`@mastra/core/workflows/evented`)
 * - Channels dispatch (`@mastra/core/channels`)
 * - Mastra Auth provider & Logger status (`@mastra/core/auth`, `@mastra/core/logger`)
 * - A2A Protocol hub (peers, tasks, status) (`@mastra/core/a2a`)
 *
 * Plain CRUD that overlaps the native `@mastra/hono` `MastraServer` surface is
 * served natively instead: datasets/schedules/background-tasks/channels CRUD
 * at `{MASTRA_API_PREFIX}/datasets|schedules|background-tasks|channels`,
 * Mastra logger at `{MASTRA_API_PREFIX}/logs`, and the A2A server endpoints at
 * `{MASTRA_API_PREFIX}/.well-known/:agentId/agent-card.json` +
 * `{MASTRA_API_PREFIX}/a2a/:agentId`.
 */
export function registerMastraExtendedRoutes(
  app: Hono,
  basePath: string,
  deps: MastraExtendedRoutesDeps,
): void {
  // ---------------------------------------------------------------------------
  // 1. Observational Memory event buffer (@mastra/core/memory/om-events)
  //
  // Observational memory status/buffer-status are served natively at
  // `{MASTRA_API_PREFIX}/memory/observational-memory*`.
  // ---------------------------------------------------------------------------
  if (deps.memoryEngine) {
    const memory = deps.memoryEngine;

    app.get(`${basePath}/memory/om/events`, (c) => {
      const threadId = c.req.query("threadId") || undefined;
      const limit = parseQueryLimit(c.req.query("limit"), 50, 256);
      return c.json({
        events: memory.omEvents.getRecentEvents({ threadId, limit }),
      });
    });

    app.post(`${basePath}/memory/om/events/ingest`, async (c) => {
      const parsed = OmEventIngestRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const translated = memory.processOmStreamChunk(parsed.data.chunk, parsed.data.threadId);
      if (!translated) {
        return c.json({ translated: false, event: null }, 200);
      }
      return c.json({ translated: true, event: translated }, 201);
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Datasets & Experiments — Matrix-specific extras (`@mastra/core/datasets`)
  //
  // Dataset/experiment CRUD is served natively at
  // `{MASTRA_API_PREFIX}/datasets/*` and `{MASTRA_API_PREFIX}/experiments/*`.
  // ---------------------------------------------------------------------------
  if (deps.datasetsEngine) {
    const datasets = deps.datasetsEngine;

    app.get(`${basePath}/datasets/status`, (c) => c.json(datasets.getStatus()));

    app.post(`${basePath}/datasets/experiments/compare`, async (c) => {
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

    app.get(`${basePath}/datasets/:id/snapshot`, async (c) => {
      try {
        const snapshot = await datasets.createSnapshot(c.req.param("id"));
        return c.json(snapshot);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 404);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 3. Schedules status & lifecycle (`@mastra/core/schedules`)
  //
  // Schedule CRUD/pause/resume/run is served natively at
  // `{MASTRA_API_PREFIX}/schedules/*`.
  // ---------------------------------------------------------------------------
  if (deps.schedulesEngine) {
    const schedules = deps.schedulesEngine;

    app.get(`${basePath}/schedules/status`, (c) =>
      c.json({
        ...schedules.getStatus(),
        recentLifecycle: schedules.getLifecycleHistory(20),
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // 4. Background Tasks — Matrix-specific enqueue/cancel/restart
  //    (`@mastra/core/background-tasks`)
  //
  // Task listing, get, resume, and the SSE stream are served natively at
  // `{MASTRA_API_PREFIX}/background-tasks*`.
  // ---------------------------------------------------------------------------
  if (deps.backgroundTasksEngine) {
    const bg = deps.backgroundTasksEngine;

    app.get(`${basePath}/background-tasks/status`, (c) => c.json(bg.getStatus()));

    app.post(`${basePath}/background-tasks`, async (c) => {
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

    app.post(`${basePath}/background-tasks/:id/cancel`, async (c) => {
      try {
        await bg.cancel(c.req.param("id"));
        return c.json({ cancelled: true });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post(`${basePath}/background-tasks/:id/restart`, async (c) => {
      try {
        const task = await bg.restart(c.req.param("id"));
        return c.json(task);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 5. Evented Workflows status (@mastra/core/workflows/evented)
  //
  // Workflow start/resume/cancel are served natively at
  // `{MASTRA_API_PREFIX}/workflows/:workflowId/*`.
  // ---------------------------------------------------------------------------
  if (deps.eventedWorkflowsEngine) {
    const evented = deps.eventedWorkflowsEngine;

    app.get(`${basePath}/workflows/evented`, (c) => c.json(evented.getStatus()));
  }

  // ---------------------------------------------------------------------------
  // 6. Channels status (`@mastra/core/channels`)
  //
  // Installation listing, connect, disconnect, and webhook dispatch are served
  // natively at `{MASTRA_API_PREFIX}/channels/*`.
  // ---------------------------------------------------------------------------
  if (deps.channelsEngine) {
    const channels = deps.channelsEngine;

    app.get(`${basePath}/channels`, (c) => c.json(channels.getStatus()));
  }

  // ---------------------------------------------------------------------------
  // 7. Mastra Auth provider status/verify & Logger status
  //    (`@mastra/core/auth`, `@mastra/core/logger`)
  //
  // Native `/auth/*` (SSO/credentials sessions) and `/logs` (Mastra log
  // transport) are served by the `@mastra/hono` adapter.
  // ---------------------------------------------------------------------------
  if (deps.authProvider) {
    const auth = deps.authProvider;

    app.get(`${basePath}/mastra/auth/status`, (c) => c.json(auth.getStatus()));

    app.post(`${basePath}/mastra/auth/verify`, async (c) => {
      const parsed = AuthVerifyRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const token = parsed.data.token ?? c.req.header("Authorization") ?? "";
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

    app.get(`${basePath}/mastra/logs/status`, (c) => c.json(loggerBundle.getStatus()));
  }

  // ---------------------------------------------------------------------------
  // 8. A2A Protocol hub — peers, tasks, status (`@mastra/core/a2a`)
  //
  // The A2A *server* endpoints (per-agent card + JSON-RPC / message-stream)
  // are served natively at `{MASTRA_API_PREFIX}/.well-known/:agentId/agent-card.json`
  // and `{MASTRA_API_PREFIX}/a2a/:agentId`. The routes below are the Matrix
  // hub's *client*-side peer registry and task store.
  // ---------------------------------------------------------------------------
  if (deps.a2aHub) {
    const a2a = deps.a2aHub;

    const serveRootCard = (c: Context) => {
      const card = a2a.buildAgentCard();
      if (!card) return c.json({ error: "No A2A agents registered" }, 404);
      return c.json(card);
    };
    app.get("/.well-known/agent-card.json", serveRootCard);

    app.get(`${basePath}/a2a/status`, (c) => c.json(a2a.getStatus()));
    app.get(`${basePath}/a2a/agents`, (c) => c.json({ agents: a2a.listExposedAgents() }));

    app.get(`${basePath}/a2a/peers`, (c) => c.json({ peers: a2a.listPeers() }));

    app.post(`${basePath}/a2a/peers`, async (c) => {
      const parsed = RegisterA2APeerRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const peer = a2a.registerPeer(parsed.data);
      return c.json(peer, 201);
    });

    app.delete(`${basePath}/a2a/peers/:peerId`, (c) => {
      const deleted = a2a.unregisterPeer(c.req.param("peerId"));
      return c.json({ deleted });
    });

    app.get(`${basePath}/a2a/peers/:peerId/card`, async (c) => {
      const forceRefresh = c.req.query("refresh") === "true";
      try {
        const card = await a2a.discoverPeerCard(c.req.param("peerId"), forceRefresh);
        return c.json(card);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post(`${basePath}/a2a/peers/:peerId/send`, async (c) => {
      const parsed = PromptRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const result = await a2a.sendToPeer(c.req.param("peerId"), parsed.data.prompt);
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post(`${basePath}/a2a/peers/:peerId/stream`, async (c) => {
      const parsed = PromptRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const output = await a2a.streamToPeer(c.req.param("peerId"), parsed.data.prompt);
        return streamSSE(c, async (sse) => {
          for await (const chunk of output.fullStream) {
            await sse.writeSSE({
              event: chunk.type,
              data: JSON.stringify(chunk),
            });
          }
        });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.get(`${basePath}/a2a/peers/:peerId/tasks/:taskId`, async (c) => {
      try {
        const task = await a2a.getPeerTask(c.req.param("peerId"), c.req.param("taskId"));
        return c.json({ task });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post(`${basePath}/a2a/peers/:peerId/tasks/:taskId/cancel`, async (c) => {
      try {
        const result = await a2a.cancelPeerTask(c.req.param("peerId"), c.req.param("taskId"));
        return c.json({ canceled: true, result });
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 9. Chat-Mode-Only Mastra Workspace / Sandbox / Skills
  //    (`@mastra/core/workspace`, `@mastra/core/skills`)
  //    Code Mode intentionally remains powered exclusively by OpenCode 2.x.
  // ---------------------------------------------------------------------------
  if (deps.chatWorkspaceEngine) {
    const chatWs = deps.chatWorkspaceEngine;

    app.get(`${basePath}/chat/workspace/status`, (c) => c.json(chatWs.getStatus()));

    app.get(`${basePath}/chat/workspace/skills`, async (c) => {
      const skills = await chatWs.listSkills();
      return c.json({ mode: "chat-only", skills });
    });

    app.post(`${basePath}/chat/workspace/init`, async (c) => {
      try {
        await chatWs.ensureInitialized();
        return c.json({ ok: true, status: chatWs.getStatus() });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 10. Durable & Loop Agents (`@mastra/core/agent/durable`, `tool-loop-agent`, `loop`)
  // ---------------------------------------------------------------------------
  if (deps.durableLoopEngine) {
    const durable = deps.durableLoopEngine;

    app.get(`${basePath}/durable/status`, (c) => c.json(durable.getStatus()));

    app.post(`${basePath}/durable/agents/:agentId/run`, async (c) => {
      const parsed = PromptRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const result = await durable.runDurable(c.req.param("agentId"), parsed.data.prompt);
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 11. Events, Signals, Hooks, Notifications, Workflow Builder & Worker
  // ---------------------------------------------------------------------------
  if (deps.orchestrationEngine) {
    const orch = deps.orchestrationEngine;

    app.get(`${basePath}/orchestration/status`, (c) => c.json(orch.getStatus()));
    app.get(`${basePath}/orchestration/hooks`, (c) =>
      c.json({ events: orch.listHookEvents(parseQueryLimit(c.req.query("limit"))) }),
    );
    app.get(`${basePath}/orchestration/signals`, (c) =>
      c.json({ signals: orch.listSignals(parseQueryLimit(c.req.query("limit"))) }),
    );
    app.post(`${basePath}/orchestration/signals`, async (c) => {
      const parsed = EmitSignalRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const signal = orch.emitSignal(parsed.data);
      return c.json({ signal }, 201);
    });
    app.post(`${basePath}/orchestration/notifications`, async (c) => {
      const parsed = CreateNotificationRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        const record = await orch.createNotification({
          threadId: parsed.data.threadId,
          resourceId: parsed.data.resourceId ?? "matrix-user",
          content: parsed.data.content,
          ...(parsed.data.scheduledAt
            ? { scheduledAt: new Date(parsed.data.scheduledAt) }
            : {}),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        return c.json({ notification: record }, 201);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
    app.get(`${basePath}/orchestration/notifications/:threadId`, async (c) => {
      const notifications = await orch.listNotifications(
        c.req.param("threadId"),
        parseQueryLimit(c.req.query("limit")),
      );
      return c.json({ notifications });
    });
    app.post(`${basePath}/orchestration/workflows/preflight`, async (c) => {
      const parsed = WorkflowPreflightRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: "Invalid workflow definition JSON" }, 400);
      }
      try {
        return c.json(orch.preflightWorkflow(parsed.data));
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // 12. Semantic Knowledge, Classifier, Predicate, Reasoning & Storage Domains
  // ---------------------------------------------------------------------------
  if (deps.semanticEngine) {
    const sem = deps.semanticEngine;

    app.get(`${basePath}/semantic/status`, (c) => c.json(sem.getStatus()));
    app.post(`${basePath}/semantic/predicate/evaluate`, async (c) => {
      const parsed = PredicateEvaluateRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      try {
        return c.json(
          sem.evaluatePredicate(
            parsed.data.predicate,
            parsed.data.context,
            parsed.data.allowedRoots,
          ),
        );
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });
    app.get(`${basePath}/semantic/reasoning`, (c) => {
      const provider = c.req.query("provider") ?? "anthropic";
      const modelId = c.req.query("modelId") ?? "claude-sonnet-4-5";
      return c.json(sem.inspectModelReasoning(provider, modelId));
    });
  }

  // ---------------------------------------------------------------------------
  // 13. Chat Mode Mastra Harness / Browser + Opt-in Coding-Agent Suite
  // ---------------------------------------------------------------------------
  if (deps.harnessEngine) {
    const harness = deps.harnessEngine;
    app.get(`${basePath}/harness/status`, (c) => c.json(harness.getStatus()));

    app.post(`${basePath}/harness/sessions`, async (c) => {
      try {
        const parsed = HarnessSessionRequestSchema.safeParse(
          await c.req.json().catch(() => null),
        );
        if (!parsed.success) {
          return c.json({ error: parsed.error.flatten() }, 400);
        }
        const session = await harness.getOrCreateChatSession(parsed.data);
        const resolvedMode = session.mode.resolve();
        return c.json(
          {
            sessionId: session.identity.getId(),
            resourceId: session.identity.getResourceId(),
            threadId: session.thread.getId(),
            modeId: resolvedMode.id,
            modeName: resolvedMode.name,
          },
          201,
        );
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post(`${basePath}/harness/sessions/:sessionId/mode`, async (c) => {
      try {
        const sessionId = c.req.param("sessionId");
        const parsed = HarnessModeRequestSchema.safeParse(
          await c.req.json().catch(() => null),
        );
        if (!parsed.success) {
          return c.json({ error: parsed.error.flatten() }, 400);
        }
        const updated = await harness.switchSessionMode(sessionId, parsed.data.modeId);
        return c.json(updated);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.delete(`${basePath}/harness/sessions/:sessionId`, async (c) => {
      const sessionId = c.req.param("sessionId");
      const deleted = await harness.deleteChatSession(sessionId);
      return c.json({ sessionId, deleted });
    });

    app.get(`${basePath}/harness/browser/state`, async (c) => {
      const threadId = c.req.query("threadId") || undefined;
      const browser = harness.getBrowser();
      const state = await browser.getBrowserState(threadId);
      const currentUrl = await browser.getCurrentUrl(threadId);
      return c.json({
        id: browser.id,
        provider: browser.provider,
        status: browser.status,
        viewport: browser.getViewport(),
        threadId: threadId ?? browser.getCurrentThread(),
        isOpen: browser.isBrowserRunning(threadId),
        currentUrl,
        tabs: state?.tabs ?? [],
        activeTabIndex: state?.activeTabIndex ?? 0,
      });
    });

    app.post(`${basePath}/harness/browser/navigate`, async (c) => {
      try {
        const parsed = BrowserNavigateRequestSchema.safeParse(
          await c.req.json().catch(() => null),
        );
        if (!parsed.success) {
          return c.json({ error: parsed.error.flatten() }, 400);
        }
        const result = await harness.getBrowser().navigate({
          ...parsed.data,
          source: "user",
        });
        return c.json(result);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }
    });

    app.post(`${basePath}/harness/browser/close`, async (c) => {
      const parsed = BrowserCloseRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const browser = harness.getBrowser();
      if (parsed.data.threadId) {
        await browser.closeThreadSession(parsed.data.threadId);
        return c.json({ closed: true, threadId: parsed.data.threadId });
      }
      await browser.close();
      return c.json({ closed: true, status: browser.status });
    });
  }
}
