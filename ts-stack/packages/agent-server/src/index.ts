import type { ModelTier } from "@matrix-agent/shared-types";
import { createAgentServer } from "./app.ts";
import {
  createVoiceRealtimeWebSocketHandler,
  type VoiceRealtimeSocketData,
} from "./voice/realtime-ws.ts";

const runtime = createAgentServer();
await runtime.ready;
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
        tierParam === "local" ||
        tierParam === "cloud-fast" ||
        tierParam === "cloud-reasoning"
          ? tierParam
          : undefined;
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
if (studioInfo.studio.enabled) {
  console.log(
    `[Mastra Studio] Embedded Playground UI available at http://${server.hostname}:${server.port}${studioInfo.studio.basePath}/`,
  );
}

const shutdown = async () => {
  console.log("[Matrix Agent] Shutting down gracefully...");
  server.stop();
  await runtime.backgroundTasksEngine.shutdown();
  await runtime.observability?.shutdown();
  await runtime.mcpHub.closeAll();
  await runtime.memoryEngine.close();
  await runtime.store.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
