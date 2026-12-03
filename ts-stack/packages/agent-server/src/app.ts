import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import {
  ApprovalDecisionRequestSchema,
  CreateSessionRequestSchema,
  SendMessageRequestSchema,
  SwitchModeRequestSchema,
} from "@matrix-agent/shared-types";
import {
  loadCoreConfig,
  MCPRegistry,
  ModelRouter,
  PgVectorStore,
  type CoreConfig,
} from "@matrix-agent/core-infra";
import { ApprovalGate } from "./approval/gate.ts";
import { MemoryBridge } from "./bridge/memory-bridge.ts";
import { SSEEventBus } from "./bus/sse-bus.ts";
import { MastraChatEngine } from "./engines/mastra-engine.ts";
import { OpenCodeV2Engine } from "./engines/opencode-engine.ts";
import { MatrixEvalsEngine } from "./evals/mastra-evals.ts";
import { MatrixAgentNetworkEngine } from "./network/mastra-network.ts";
import { MatrixRagEngine } from "./rag/mastra-rag.ts";
import { MatrixTelemetry } from "./telemetry/mastra-telemetry.ts";
import { MatrixWorkflowEngine } from "./workflows/mastra-workflows.ts";

export interface AgentServerRuntime {
  app: Hono;
  config: CoreConfig;
  store: PgVectorStore;
  mcpRegistry: MCPRegistry;
  bus: SSEEventBus;
}

export function createAgentServer(config = loadCoreConfig()): AgentServerRuntime {
  const app = new Hono();
  const store = new PgVectorStore(config.DATABASE_URL);
  const modelRouter = new ModelRouter(config);
  const mcpRegistry = new MCPRegistry({ enableAppleScripts: config.MCP_ENABLE_APPLE_SCRIPTS });
  const bus = new SSEEventBus();
  const approvalGate = new ApprovalGate(store, bus);
  const memoryBridge = new MemoryBridge(store, bus);

  const telemetry = new MatrixTelemetry();
  const evalsEngine = new MatrixEvalsEngine(telemetry);

  const workflowEngine = new MatrixWorkflowEngine({
    config,
    modelRouter,
    store,
    mcpRegistry,
  });

  const ragEngine = new MatrixRagEngine(store);

  const networkEngine = new MatrixAgentNetworkEngine({
    modelRouter,
    store,
    mcpRegistry,
    ragEngine,
    evalsEngine,
    telemetry,
  });

  const mastraEngine = new MastraChatEngine({
    config,
    modelRouter,
    store,
    mcpRegistry,
    approvalGate,
    memoryBridge,
    bus,
    workflowEngine,
    ragEngine,
    networkEngine,
    evalsEngine,
    telemetry,
  });

  const opencodeEngine = new OpenCodeV2Engine({
    config,
    modelRouter,
    store,
    approvalGate,
    memoryBridge,
    bus,
  });

  const activeTurnAborts = new Map<string, AbortController>();

  app.use("*", cors());

  // Optional Bearer token guard for Tailscale / multi-device access
  app.use("/api/*", async (c, next) => {
    if (!config.OMNI_AUTH_TOKEN || config.OMNI_AUTH_TOKEN === "change-me-in-tailscale-or-local") {
      return next();
    }
    const authHeader = c.req.header("Authorization");
    if (authHeader !== `Bearer ${config.OMNI_AUTH_TOKEN}`) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    return next();
  });

  // ---------------------------------------------------------------------------
  // Health & Telemetry
  // ---------------------------------------------------------------------------
  app.get("/health", async (c) => {
    const [dbHealth, mlxHealth, opencodeHealth] = await Promise.all([
      store.healthCheck(),
      modelRouter.checkLocalMLXHealth(),
      opencodeEngine.checkHealth(),
    ]);

    return c.json({
      status: dbHealth.ok ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      services: {
        postgres: dbHealth,
        mlxLocal: mlxHealth,
        opencodeV2: opencodeHealth,
        cloudGateway: modelRouter.getCloudGatewayStatus(),
        mlxModels: modelRouter.listLocalModels(),
        mlxQueue: modelRouter.mlxQueue.snapshot(),
        sseConnections: bus.activeConnectionCount(),
        mcpToolsCount: mcpRegistry.listTools().length,
      },
    });
  });

  app.get("/api/v1/models", (c) => {
    const rawMode = c.req.query("mode");
    const mode = rawMode === "code" ? "code" : "chat";
    return c.json({
      mode,
      models: modelRouter.listSelectableModels(mode),
    });
  });

  // ---------------------------------------------------------------------------
  // Mastra Working Memory & pgvector Semantic Recall Endpoints
  // ---------------------------------------------------------------------------
  app.get("/api/v1/memory/working", async (c) => {
    const [workingMemory, recent] = await Promise.all([
      store.getWorkingMemory(),
      store.listRecentMemories({ limit: 20 }),
    ]);
    return c.json({
      workingMemory,
      recentCount: recent.length,
      recent,
    });
  });

  app.put("/api/v1/memory/working", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { content?: unknown };
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content) return c.json({ error: "Working memory content cannot be empty" }, 400);
    const saved = await store.upsertWorkingMemory(content);
    return c.json({ workingMemory: saved.content, entry: saved });
  });

  app.get("/api/v1/memory/search", async (c) => {
    const q = c.req.query("q")?.trim() ?? "";
    if (!q) return c.json({ results: [] });
    const results = await store.semanticRecall(q, { limit: 10, minSimilarity: 0.08 });
    return c.json({ query: q, results });
  });

  // ---------------------------------------------------------------------------
  // Mastra vNext Workflows (Start / Suspend / Resume)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/workflows", (c) => {
    return c.json({ workflows: workflowEngine.listWorkflows() });
  });

  app.post("/api/v1/workflows/:id/run", async (c) => {
    const workflowId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const outcome = await workflowEngine.startWorkflow(workflowId, body);
      return c.json(outcome);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to run workflow" },
        400,
      );
    }
  });

  app.post("/api/v1/workflows/:id/runs/:runId/resume", async (c) => {
    const workflowId = c.req.param("id");
    const runId = c.req.param("runId");
    const body = (await c.req.json().catch(() => ({}))) as {
      stepId?: string;
      resumeData?: Record<string, unknown>;
    };
    const stepId = body.stepId || "save-to-notes";
    try {
      const outcome = await workflowEngine.resumeWorkflow(
        workflowId,
        runId,
        stepId,
        body.resumeData ?? {},
      );
      return c.json(outcome);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to resume workflow" },
        400,
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Sessions & Mode Switching (Chat <-> Code)
  // ---------------------------------------------------------------------------
  app.post("/api/v1/sessions", async (c) => {
    const parsed = CreateSessionRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const normalizedTier = modelRouter.normalizeTier(parsed.data.modelTier, parsed.data.mode);
    const session = await store.createSession({
      mode: parsed.data.mode,
      title: parsed.data.title ?? (parsed.data.mode === "code" ? "Coding Session" : "Chat Session"),
      workspacePath: parsed.data.workspacePath ?? config.OPENCODE_DEFAULT_WORKSPACE,
      modelTier: normalizedTier,
    });

    bus.emit(session.id, "session.updated", { session });
    return c.json({ session }, 201);
  });

  app.get("/api/v1/sessions", async (c) => {
    const rawMode = c.req.query("mode");
    const modeFilter = rawMode === "chat" || rawMode === "code" ? rawMode : undefined;
    const sessions = await store.listSessions(50, modeFilter);
    return c.json({ sessions });
  });

  app.get("/api/v1/sessions/:id", async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const messages = await store.listMessages(session.id, 100);
    const activeStream = bus.getActiveStream(session.id);
    return c.json({ session, messages, activeStream });
  });

  app.patch("/api/v1/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      title?: unknown;
      workspacePath?: unknown;
    };

    let updated = null;
    if (typeof body.title === "string") {
      const title = body.title.trim().slice(0, 200);
      if (!title) return c.json({ error: "Title cannot be empty" }, 400);
      updated = await store.renameSession(sessionId, title);
    }

    if (typeof body.workspacePath === "string") {
      const rawPath = body.workspacePath.trim();
      const expanded = rawPath.startsWith("~/") ? join(homedir(), rawPath.slice(2)) : rawPath;
      const resolvedPath = resolve(expanded);
      if (!existsSync(resolvedPath) || !statSync(resolvedPath).isDirectory()) {
        return c.json({ error: `Directory does not exist: ${resolvedPath}` }, 400);
      }
      updated = await store.updateSessionWorkspace(sessionId, resolvedPath);
    }

    if (!updated) {
      return c.json({ error: "Session not found or no valid fields provided" }, 404);
    }

    bus.emit(sessionId, "session.updated", { session: updated });
    return c.json({ session: updated });
  });

  // ---------------------------------------------------------------------------
  // Project Workspace Directory Discovery & Native macOS Picker (Code Mode)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/workspaces", (c) => {
    const defaultWorkspace = resolve(config.OPENCODE_DEFAULT_WORKSPACE);
    const rawDir = c.req.query("dir")?.trim();
    const initialDir = rawDir
      ? resolve(rawDir.startsWith("~/") ? join(homedir(), rawDir.slice(2)) : rawDir)
      : dirname(defaultWorkspace);

    const targetDir =
      existsSync(initialDir) && statSync(initialDir).isDirectory() ? initialDir : homedir();
    const parent = dirname(targetDir);
    const parentDir = parent !== targetDir ? parent : null;

    const entries: Array<{ name: string; path: string; isGitRepo: boolean }> = [];
    try {
      const items = readdirSync(targetDir, { withFileTypes: true });
      for (const item of items) {
        if (item.name.startsWith(".")) continue;
        if (!item.isDirectory()) continue;
        const fullPath = join(targetDir, item.name);
        const isGitRepo = existsSync(join(fullPath, ".git"));
        entries.push({ name: item.name, path: fullPath, isGitRepo });
      }
      entries.sort((a, b) => {
        if (a.isGitRepo !== b.isGitRepo) return a.isGitRepo ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    } catch {
      // Permission-restricted folders return empty entries gracefully
    }

    return c.json({
      defaultWorkspace,
      currentDir: targetDir,
      parentDir,
      entries: entries.slice(0, 120),
    });
  });

  app.post("/api/v1/workspaces/pick", async (c) => {
    if (process.platform !== "darwin") {
      return c.json({ error: "Native folder picker is only supported on macOS" }, 400);
    }
    try {
      const proc = Bun.spawn(
        [
          "osascript",
          "-e",
          'POSIX path of (choose folder with prompt "选择 Code 模式项目目录")',
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const stdout = await new Response(proc.stdout).text();
      const exitCode = await proc.exited;
      if (exitCode !== 0) {
        return c.json({ path: null, cancelled: true });
      }
      const picked = stdout.trim().replace(/\/+$/, "");
      if (!picked) {
        return c.json({ path: null, cancelled: true });
      }
      return c.json({ path: picked, cancelled: false });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to open folder picker" },
        500,
      );
    }
  });

  app.delete("/api/v1/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const ctrl = activeTurnAborts.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeTurnAborts.delete(sessionId);
    }

    const deleted = await store.deleteSession(sessionId);
    if (!deleted) return c.json({ error: "Session not found" }, 404);
    return c.json({ deleted: true, sessionId });
  });

  app.patch("/api/v1/sessions/:id/mode", async (c) => {
    const sessionId = c.req.param("id");
    const existing = await store.getSession(sessionId);
    if (!existing) return c.json({ error: "Session not found" }, 404);

    const parsed = SwitchModeRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    if (existing.mode !== parsed.data.mode) {
      const existingMessages = await store.countMessages(sessionId);
      if (existingMessages > 0) {
        return c.json(
          { error: "Cannot switch mode on a conversation that has already started. Please start a new session." },
          409,
        );
      }
    }

    let bridgedMemoryCount = 0;
    if (parsed.data.syncMemory && existing.mode !== parsed.data.mode) {
      const syncResult = await memoryBridge.syncOnModeSwitch(sessionId, existing.mode, parsed.data.mode);
      bridgedMemoryCount = syncResult.entriesSynced;
    }

    const updated = await store.updateSessionMode(sessionId, parsed.data.mode, parsed.data.workspacePath);
    if (!updated) return c.json({ error: "Failed to update session" }, 500);

    bus.emit(sessionId, "mode.switched", {
      from: existing.mode,
      to: updated.mode,
      bridgedMemoryCount,
    });
    bus.emit(sessionId, "session.updated", { session: updated });

    return c.json({ session: updated, bridgedMemoryCount });
  });

  // ---------------------------------------------------------------------------
  // Unified Message Dispatch (Mastra vs OpenCode V2)
  // ---------------------------------------------------------------------------
  app.post("/api/v1/sessions/:id/messages", async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    const parsed = SendMessageRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    await store.appendMessage({
      sessionId: session.id,
      role: "user",
      mode: session.mode,
      platform: parsed.data.platform,
      content: parsed.data.content,
      metadata: parsed.data.context ? { context: parsed.data.context } : {},
    });

    const assistantMessageId = crypto.randomUUID();
    activeTurnAborts.get(session.id)?.abort();
    const abortController = new AbortController();
    activeTurnAborts.set(session.id, abortController);

    // Run engine asynchronously so responses stream over the global SSE bus to all subscribed devices
    const runner =
      session.mode === "code"
        ? opencodeEngine.handleMessage(session, parsed.data, assistantMessageId, abortController.signal)
        : mastraEngine.handleMessage(session, parsed.data, assistantMessageId, abortController.signal);

    runner
      .catch((err) => {
        if (abortController.signal.aborted) return;
        bus.emit(session.id, "error", {
          code: "ENGINE_EXECUTION_ERROR",
          message: err instanceof Error ? err.message : String(err),
          recoverable: true,
        });
      })
      .finally(() => {
        if (activeTurnAborts.get(session.id) === abortController) {
          activeTurnAborts.delete(session.id);
        }
      });

    return c.json({ accepted: true, messageId: assistantMessageId, mode: session.mode }, 202);
  });

  app.post("/api/v1/sessions/:id/abort", (c) => {
    const sessionId = c.req.param("id");
    const ctrl = activeTurnAborts.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeTurnAborts.delete(sessionId);
    }
    bus.clearActiveStream(sessionId);
    return c.json({ aborted: Boolean(ctrl) });
  });

  app.post("/api/v1/sessions/:id/truncate", async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as { keepCount?: unknown };
    const keepCount =
      typeof body.keepCount === "number" && Number.isFinite(body.keepCount) && body.keepCount >= 0
        ? Math.floor(body.keepCount)
        : null;
    if (keepCount === null) {
      return c.json({ error: "Invalid keepCount" }, 400);
    }

    const ctrl = activeTurnAborts.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      activeTurnAborts.delete(sessionId);
    }

    const deletedCount = await store.truncateMessages(sessionId, keepCount);
    const remainingCount = await store.countMessages(sessionId);
    return c.json({ deletedCount, remainingCount });
  });

  // ---------------------------------------------------------------------------
  // High-Risk Permission Approval Endpoints
  // ---------------------------------------------------------------------------
  app.get("/api/v1/approvals/pending", async (c) => {
    const approvals = await store.listPendingApprovals();
    return c.json({ approvals });
  });

  app.post("/api/v1/approvals/:id/decision", async (c) => {
    const approvalId = c.req.param("id");
    const parsed = ApprovalDecisionRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: "Invalid decision", details: parsed.error.flatten() }, 400);
    }

    const updated = await approvalGate.submitDecision(
      approvalId,
      parsed.data.decision,
      parsed.data.platform,
      parsed.data.reason,
    );

    if (!updated) return c.json({ error: "Approval request not found" }, 404);
    return c.json({ approval: updated });
  });

  // ---------------------------------------------------------------------------
  // Mastra RAG Local Knowledge Base (@mastra/rag + pgvector)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/rag/documents", async (c) => {
    const limitParam = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 100;
    const [stats, documents] = await Promise.all([
      ragEngine.getStats(),
      ragEngine.listDocuments(limit),
    ]);
    return c.json({ stats, documents });
  });

  app.post("/api/v1/rag/ingest", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      path?: string;
      recursive?: boolean;
      maxFiles?: number;
      title?: string;
      content?: string;
      source?: string;
      docType?: "markdown" | "text" | "json" | "html";
      chunkSize?: number;
      overlap?: number;
      metadata?: Record<string, unknown>;
    };

    try {
      if (typeof body.path === "string" && body.path.trim().length > 0) {
        const result = await ragEngine.ingestPath({
          targetPath: body.path.trim(),
          recursive: body.recursive,
          maxFiles: body.maxFiles,
          chunkSize: body.chunkSize,
          overlap: body.overlap,
        });
        return c.json(result);
      }

      if (typeof body.content === "string" && body.content.trim().length > 0) {
        const title =
          typeof body.title === "string" && body.title.trim().length > 0
            ? body.title.trim()
            : "Untitled Note";
        const result = await ragEngine.ingestText({
          title,
          content: body.content,
          source: body.source,
          docType: body.docType,
          chunkSize: body.chunkSize,
          overlap: body.overlap,
          metadata: body.metadata,
        });
        return c.json(result);
      }

      return c.json(
        { error: "Provide either `path` (file or directory) or `content` (raw text) to ingest." },
        400,
      );
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.post("/api/v1/rag/query", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      query?: string;
      topK?: number;
      minSimilarity?: number;
      sourcePrefix?: string;
    };

    const query = typeof body.query === "string" ? body.query.trim() : "";
    if (!query) {
      return c.json({ error: "Missing `query` field" }, 400);
    }

    try {
      const results = await ragEngine.query({
        query,
        topK: body.topK,
        minSimilarity: body.minSimilarity,
        sourcePrefix: body.sourcePrefix,
      });
      return c.json({ query, count: results.length, results });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  app.delete("/api/v1/rag/documents/:id", async (c) => {
    const idOrSource = decodeURIComponent(c.req.param("id"));
    const deleted = await ragEngine.deleteDocument(idOrSource);
    if (!deleted) {
      return c.json({ error: "Document not found" }, 404);
    }
    return c.json({ deleted: true, id: idOrSource });
  });

  // ---------------------------------------------------------------------------
  // Mastra Agent Network (Multi-Agent Collaboration)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/network/agents", (c) => {
    return c.json({
      networkName: "matrix-collaborative-network",
      agents: networkEngine.listSpecialists(),
    });
  });

  app.post("/api/v1/network/run", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      task?: string;
      modelTier?: "local" | "cloud-fast" | "cloud-reasoning";
    };
    const task = typeof body.task === "string" ? body.task.trim() : "";
    if (!task) {
      return c.json({ error: "Missing `task` field" }, 400);
    }

    try {
      const result = await networkEngine.runTask({
        task,
        modelTier: body.modelTier,
      });
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Mastra Evals (Quality & Faithfulness Metrics)
  // ---------------------------------------------------------------------------
  app.get("/api/v1/evals", (c) => {
    const limitParam = Number(c.req.query("limit") ?? "30");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 30;
    return c.json(evalsEngine.getSummary(limit));
  });

  app.post("/api/v1/evals/run", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      input?: string;
      output?: string;
      context?: string;
      modelId?: string;
    };
    const input = typeof body.input === "string" ? body.input.trim() : "";
    const output = typeof body.output === "string" ? body.output.trim() : "";
    if (!input || !output) {
      return c.json({ error: "Both `input` and `output` are required" }, 400);
    }

    const record = await evalsEngine.evaluateTurn({
      source: "manual",
      input,
      output,
      context: typeof body.context === "string" ? body.context : undefined,
      modelId: typeof body.modelId === "string" ? body.modelId : undefined,
    });
    return c.json({ evaluation: record });
  });

  // ---------------------------------------------------------------------------
  // Mastra OpenTelemetry Traces & Summary
  // ---------------------------------------------------------------------------
  app.get("/api/v1/telemetry/traces", (c) => {
    const limitParam = Number(c.req.query("limit") ?? "50");
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 200) : 50;
    return c.json({
      summary: telemetry.getSummary(),
      spans: telemetry.listSpans(limit),
    });
  });

  // ---------------------------------------------------------------------------
  // MCP Tools Discovery
  // ---------------------------------------------------------------------------
  app.get("/api/v1/mcp/tools", (c) => {
    const tools = mcpRegistry.listTools().map((t) => ({
      name: t.name,
      serverId: t.serverId,
      description: t.description,
      riskLevel: t.riskLevel,
      inputSchema: t.inputSchema,
    }));
    return c.json({ tools });
  });

  // ---------------------------------------------------------------------------
  // Global & Per-Session SSE Event Streams
  // ---------------------------------------------------------------------------
  const handleSSE = (c: Context, sessionId: string | null) => {
    const lastEventId = c.req.header("Last-Event-ID") ?? null;

    return streamSSE(c, async (stream) => {
      const unsubscribe = bus.subscribe(
        sessionId,
        (event) => {
          void stream.writeSSE({
            id: event.eventId,
            event: event.type,
            data: JSON.stringify(event),
          });
        },
        lastEventId,
      );

      const sendHeartbeat = () => {
        const eventId = bus.nextEventId();
        return stream.writeSSE({
          id: eventId,
          event: "heartbeat",
          data: JSON.stringify({
            eventId,
            sessionId: sessionId ?? "global",
            timestamp: new Date().toISOString(),
            type: "heartbeat",
            payload: { activeConnections: bus.activeConnectionCount() },
          }),
        });
      };

      // Flush initial SSE frame immediately so HTTP clients resolve headers without waiting for the first interval
      await sendHeartbeat();

      const heartbeatTimer = setInterval(() => {
        void sendHeartbeat();
      }, 20_000);

      stream.onAbort(() => {
        clearInterval(heartbeatTimer);
        unsubscribe();
      });

      // Keep stream open until client disconnects
      await new Promise<void>((resolve) => {
        stream.onAbort(() => resolve());
      });
    });
  };

  app.get("/api/v1/events", (c) => handleSSE(c, null));
  app.get("/api/v1/sessions/:id/events", (c) => handleSSE(c, c.req.param("id")));

  return { app, config, store, mcpRegistry, bus };
}
