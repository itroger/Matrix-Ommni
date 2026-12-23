import type { ModelTier } from "@matrix-agent/shared-types";
import { createAgentServer } from "./app.ts";
import {
  createVoiceRealtimeWebSocketHandler,
  type VoiceRealtimeSocketData,
} from "./mastra/voice/realtime-ws.ts";

const runtime = createAgentServer();
await runtime.ready;
try {
  // Matrix business tables are defined solely by the Drizzle schema and its
  // versioned migrations. Existing databases upgrade in place; fresh ones
  // initialize before pending-turn recovery runs.
  await runtime.store.migrate();
} catch (err) {
  console.warn(
    `[Matrix Agent] Business schema migration failed: ${err instanceof Error ? err.message : String(err)}`,
  );
}
void runtime.turns
  .recoverPendingTurns()
  .then(({ recoveredQueued, markedInterrupted }) => {
    if (recoveredQueued > 0 || markedInterrupted > 0) {
      console.info(
        `[Matrix Agent] Recovered pending turns on boot: ${recoveredQueued} queued re-enqueued, ${markedInterrupted} running marked interrupted.`,
      );
    }
  })
  .catch((err) => {
    console.warn(
      `[Matrix Agent] Deferred pending-turn recovery failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
// Matrix workflows run on the Mastra evented execution engine and only
// dispatch steps while workers are running. `scheduler.enabled` independently
// controls schedule workers, so start workers even when schedules are disabled.
await runtime.mastra.startWorkers().catch((err) => {
  console.warn(
    `[Mastra Workers] Failed to start event engine/scheduler workers at boot: ${err instanceof Error ? err.message : String(err)}`,
  );
});
// The self-hosted server does not use @mastra/deployer's generated boot hook.
// With the default in-process PubSub, Mastra restarts active evented workflow
// runs only when this recovery pass is triggered explicitly at boot.
void runtime.mastra.restartAllActiveWorkflowRuns().catch((err) => {
  console.warn(
    `[Mastra Workers] Failed to recover active workflow runs at boot: ${err instanceof Error ? err.message : String(err)}`,
  );
});
void runtime.chatWorkspaceEngine.ensureInitialized().catch((err) => {
  console.warn(
    `[Chat Workspace] Deferred workspace init failed: ${err instanceof Error ? err.message : String(err)}`,
  );
});
const voiceRealtimeWs = createVoiceRealtimeWebSocketHandler(runtime.voiceEngine);

const server = Bun.serve<VoiceRealtimeSocketData>({
  hostname: runtime.config.OMNI_HOST,
  port: runtime.config.OMNI_PORT,
  idleTimeout: 0, // Required for long-lived SSE & WebSocket connections
  fetch(req, bunServer) {
    const url = new URL(req.url);
    if (url.pathname === `${runtime.config.MASTRA_API_PREFIX}/matrix/voice/realtime`) {
      const auth = runtime.authorizeWebSocketRequest(req);
      if (!auth.ok) {
        return Response.json({ error: auth.error }, { status: auth.status });
      }
      const tierParam = url.searchParams.get("modelTier");
      const modelTier: ModelTier | undefined =
        tierParam === "local" || tierParam === "cloud-fast" ? tierParam : undefined;
      const sampleRateParam = Number(url.searchParams.get("sampleRate") ?? "");
      const upgraded = bunServer.upgrade(req, {
        data: {
          sessionId: url.searchParams.get("sessionId") ?? undefined,
          speaker: url.searchParams.get("speaker") ?? undefined,
          language: url.searchParams.get("language") ?? undefined,
          modelTier,
          sampleRate:
            Number.isFinite(sampleRateParam) && sampleRateParam > 0 ? sampleRateParam : undefined,
        },
      });
      if (upgraded) return undefined;
      return Response.json({ error: "WebSocket upgrade required" }, { status: 426 });
    }
    return runtime.app.fetch(req);
  },
  websocket: voiceRealtimeWs,
});

const studioInfo = runtime.mastraStudio.getInfo();
console.log(
  `[Matrix Agent] Dual-Core Hono Gateway listening on http://${server.hostname}:${server.port}`,
);
console.log(
  `[Mastra Hono] Adapter mounted at http://${server.hostname}:${server.port}${studioInfo.serverAdapter.apiPrefix} ` +
    `(deployer: ${studioInfo.deployer.kind}, agents: ${studioInfo.registered.agents.length}, workflows: ${studioInfo.registered.workflows.length})`,
);
console.log(
  `[Mastra Studio] Launch standalone Playground UI via \`bun run studio\` (${studioInfo.studio.standaloneUrl})`,
);

const shutdown = async () => {
  console.log("[Matrix Agent] Shutting down gracefully...");
  server.stop();
  await runtime.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
