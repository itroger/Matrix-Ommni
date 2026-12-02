import { createAgentServer } from "./app.ts";

const runtime = createAgentServer();

const server = Bun.serve({
  hostname: runtime.config.OMNI_HOST,
  port: runtime.config.OMNI_PORT,
  fetch: runtime.app.fetch,
  idleTimeout: 0, // Required for long-lived SSE connections
});

console.log(
  `[Matrix Agent] Dual-Core Hono Gateway listening on http://${server.hostname}:${server.port}`,
);

const shutdown = async () => {
  console.log("[Matrix Agent] Shutting down gracefully...");
  server.stop();
  await runtime.mcpRegistry.closeAll();
  await runtime.store.close();
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
