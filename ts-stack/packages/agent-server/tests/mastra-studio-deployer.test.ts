import { describe, expect, test } from "bun:test";
import { CloudflareDeployer } from "@mastra/deployer-cloudflare";
import { NetlifyDeployer } from "@mastra/deployer-netlify";
import { VercelDeployer } from "@mastra/deployer-vercel";
import { PostgresStore } from "@mastra/pg";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { createAgentServer } from "../src/app.ts";
import {
  createMastraDeployer,
  describeMastraDeployer,
} from "../src/mastra/deployer.ts";
import {
  renderStudioIndexHtml,
  resolveStudioAssetsDir,
} from "../src/mastra/studio.ts";

const TEST_TOKEN = "test-mastra-studio-token-12345";

function buildTestConfig(overrides: Record<string, string | undefined> = {}) {
  return loadCoreConfig({
    OMNI_HOST: "127.0.0.1",
    OMNI_PORT: "3000",
    OMNI_AUTH_TOKEN: TEST_TOKEN,
    DATABASE_URL: "postgres://postgres:postgres@127.0.0.1:5432/omni_agent",
    MCP_ENABLE_APPLE_SCRIPTS: "false",
    ...overrides,
  });
}

describe("@mastra/deployer-* pluggable factory", () => {
  test("returns undefined and self-hosted-hono metadata when MASTRA_DEPLOYER=none", () => {
    const config = buildTestConfig({ MASTRA_DEPLOYER: "none" });
    expect(createMastraDeployer(config)).toBeUndefined();
    const info = describeMastraDeployer(config);
    expect(info.kind).toBe("none");
    expect(info.configured).toBe(false);
    expect(info.className).toBeNull();
    expect(info.runtime).toBe("self-hosted-hono");
  });

  test("creates VercelDeployer with configured options", () => {
    const config = buildTestConfig({
      MASTRA_DEPLOYER: "vercel",
      MASTRA_DEPLOYER_VERCEL_MAX_DURATION: "120",
      MASTRA_DEPLOYER_VERCEL_MEMORY: "2048",
      MASTRA_DEPLOYER_VERCEL_REGIONS: "iad1, sfo1",
      MASTRA_DEPLOYER_VERCEL_STUDIO: "true",
    });
    const deployer = createMastraDeployer(config);
    expect(deployer).toBeInstanceOf(VercelDeployer);

    const info = describeMastraDeployer(config);
    expect(info.kind).toBe("vercel");
    expect(info.configured).toBe(true);
    expect(info.className).toBe("VercelDeployer");
    expect(info.options).toEqual({
      maxDuration: 120,
      memory: 2048,
      regions: ["iad1", "sfo1"],
      studio: true,
    });
  });

  test("creates CloudflareDeployer with configured name & compatibility_date", () => {
    const config = buildTestConfig({
      MASTRA_DEPLOYER: "cloudflare",
      MASTRA_DEPLOYER_CLOUDFLARE_NAME: "matrix-edge-worker",
      MASTRA_DEPLOYER_CLOUDFLARE_COMPATIBILITY_DATE: "2026-01-15",
    });
    const deployer = createMastraDeployer(config);
    expect(deployer).toBeInstanceOf(CloudflareDeployer);

    const info = describeMastraDeployer(config);
    expect(info.kind).toBe("cloudflare");
    expect(info.configured).toBe(true);
    expect(info.className).toBe("CloudflareDeployer");
    expect(info.options).toEqual({
      name: "matrix-edge-worker",
      compatibility_date: "2026-01-15",
    });
  });

  test("creates NetlifyDeployer with serverless or edge target", () => {
    const config = buildTestConfig({
      MASTRA_DEPLOYER: "netlify",
      MASTRA_DEPLOYER_NETLIFY_TARGET: "edge",
    });
    const deployer = createMastraDeployer(config);
    expect(deployer).toBeInstanceOf(NetlifyDeployer);

    const info = describeMastraDeployer(config);
    expect(info.kind).toBe("netlify");
    expect(info.configured).toBe(true);
    expect(info.className).toBe("NetlifyDeployer");
    expect(info.options).toEqual({ target: "edge" });
  });
});

describe("Mastra Studio HTML rendering & assets discovery", () => {
  test("resolves pre-built Studio assets from installed mastra package", () => {
    const dir = resolveStudioAssetsDir();
    expect(dir).not.toBeNull();
  });

  test("replaces all %%MASTRA_*%% placeholders without leaking raw tokens", () => {
    const template = [
      `<base href="%%MASTRA_STUDIO_BASE_PATH%%/" />`,
      `<script>`,
      `window.MASTRA_SERVER_PROTOCOL = '%%MASTRA_SERVER_PROTOCOL%%';`,
      `window.MASTRA_SERVER_HOST = '%%MASTRA_SERVER_HOST%%';`,
      `window.MASTRA_SERVER_PORT = '%%MASTRA_SERVER_PORT%%';`,
      `window.MASTRA_API_PREFIX = '%%MASTRA_API_PREFIX%%';`,
      `window.MASTRA_HIDE_CLOUD_CTA = '%%MASTRA_HIDE_CLOUD_CTA%%';`,
      `window.MASTRA_UNKNOWN_FLAG = '%%MASTRA_UNKNOWN_FLAG%%';`,
      `</script>`,
    ].join("\n");

    const rendered = renderStudioIndexHtml(template, {
      protocol: "http",
      host: "127.0.0.1",
      port: "3000",
      apiPrefix: "/api/mastra",
      studioBasePath: "/studio",
      hideCloudCta: true,
      instanceId: "inst-123",
    });

    expect(rendered).toContain(`<base href="/studio/" />`);
    expect(rendered).toContain(`window.MASTRA_SERVER_HOST = '127.0.0.1';`);
    expect(rendered).toContain(`window.MASTRA_SERVER_PORT = '3000';`);
    expect(rendered).toContain(`window.MASTRA_API_PREFIX = '/api/mastra';`);
    expect(rendered).toContain(`window.MASTRA_HIDE_CLOUD_CTA = 'true';`);
    expect(rendered).not.toContain("%%MASTRA_");
  });
});

describe("Self-built Hono + @mastra/hono MastraServer + Embedded Studio integration", () => {
  test("mounts unified Mastra agents, workflows, OpenAPI, Studio UI, and enforces auth & CORS", async () => {
    const runtime = createAgentServer(
      buildTestConfig({
        MASTRA_DEPLOYER: "vercel",
      }),
    );
    await runtime.ready;

    try {
      // Unified Mastra shares the real @mastra/pg PostgresStore (and its pool/domains) with MatrixMemoryEngine
      const mastraStorage = runtime.mastra.getStorage();
      const memoryStorage = runtime.memoryEngine.getStorage();
      expect(mastraStorage).toBeInstanceOf(PostgresStore);
      expect(mastraStorage?.id).toBe(memoryStorage.id);
      expect(mastraStorage?.stores).toBe(memoryStorage.stores as unknown);
      expect((mastraStorage as unknown as PostgresStore).pool).toBe(
        (memoryStorage as PostgresStore).pool,
      );

      // Unified Mastra holds chat agent, network specialist/supervisor agents, workflows, and deployer
      expect(runtime.deployer).toBeInstanceOf(VercelDeployer);
      expect(Object.keys(runtime.mastra.listAgents())).toEqual(
        expect.arrayContaining([
          "matrixChat",
          "researchAgent",
          "workspaceAgent",
          "writerAgent",
          "networkSupervisor",
        ]),
      );
      expect(Object.keys(runtime.mastra.listWorkflows())).toEqual(
        expect.arrayContaining([
          "daily-briefing",
          "workspace-audit",
          "iterative-research",
          "context-collector",
          "memory-archive",
        ]),
      );

      // 1. /api/mastra/agents requires Bearer token
      const unauthAgentsRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/api/mastra/agents", {
          headers: { Host: "127.0.0.1:3000" },
        }),
      );
      expect(unauthAgentsRes.status).toBe(401);

      // 2. Authorized /api/mastra/agents returns all unified agents + CORS header for standalone Studio (:4111)
      const agentsRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/api/mastra/agents", {
          headers: {
            Host: "127.0.0.1:3000",
            Origin: "http://localhost:4111",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(agentsRes.status).toBe(200);
      expect(agentsRes.headers.get("access-control-allow-origin")).toBe(
        "http://localhost:4111",
      );
      const agentsJson = (await agentsRes.json()) as Record<string, unknown>;
      expect(Object.keys(agentsJson)).toEqual(
        expect.arrayContaining([
          "matrix-chat-assistant",
          "research-agent",
          "workspace-agent",
          "writer-agent",
          "matrix-network-supervisor",
        ]),
      );

      // 3. Authorized /api/mastra/workflows lists Matrix workflows
      const workflowsRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/api/mastra/workflows", {
          headers: {
            Host: "127.0.0.1:3000",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(workflowsRes.status).toBe(200);
      const workflowsJson = (await workflowsRes.json()) as Record<string, unknown>;
      expect(Object.keys(workflowsJson)).toEqual(
        expect.arrayContaining(["daily-briefing", "workspace-audit"]),
      );

      // 4. OpenAPI spec served via @mastra/hono
      const openapiRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/api/mastra/openapi.json", {
          headers: {
            Host: "127.0.0.1:3000",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(openapiRes.status).toBe(200);
      const openapiJson = (await openapiRes.json()) as { openapi?: string };
      expect(typeof openapiJson.openapi).toBe("string");

      // 5. Studio & deployer info endpoint
      const infoRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/api/mastra/matrix/mastra/studio/info", {
          headers: {
            Host: "127.0.0.1:3000",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(infoRes.status).toBe(200);
      const infoJson = (await infoRes.json()) as {
        studio: { enabled: boolean; basePath: string };
        serverAdapter: { package: string; apiPrefix: string };
        deployer: { kind: string; className: string };
      };
      expect(infoJson.studio.enabled).toBe(true);
      expect(infoJson.studio.basePath).toBe("/studio");
      expect(infoJson.serverAdapter.package).toBe("@mastra/hono");
      expect(infoJson.serverAdapter.apiPrefix).toBe("/api/mastra");
      expect(infoJson.deployer.kind).toBe("vercel");
      expect(infoJson.deployer.className).toBe("VercelDeployer");

      // 6. Embedded Studio HTML served at /studio/ with substituted config
      const studioRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/studio/", {
          headers: { Host: "127.0.0.1:3000" },
        }),
      );
      expect(studioRes.status).toBe(200);
      const studioHtml = await studioRes.text();
      expect(studioHtml).toContain("Mastra Studio");
      expect(studioHtml).toContain(`window.MASTRA_API_PREFIX = '/api/mastra';`);
      expect(studioHtml).toContain(`window.MASTRA_STUDIO_BASE_PATH = '/studio';`);
      expect(studioHtml).not.toContain("%%MASTRA_");

      // 7. Embedded Studio SSE refresh-events connects cleanly
      const controller = new AbortController();
      const refreshRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/studio/refresh-events", {
          headers: { Host: "127.0.0.1:3000" },
          signal: controller.signal,
        }),
      );
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.headers.get("content-type")).toContain("text/event-stream");
      const reader = refreshRes.body!.getReader();
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      expect(text).toContain("data: connected");
      controller.abort();
      reader.releaseLock();

      // 8. Studio path traversal is rejected
      const traversalRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/studio/..%2F..%2Fpackage.json", {
          headers: { Host: "127.0.0.1:3000" },
        }),
      );
      expect(traversalRes.status).toBe(403);
    } finally {
      await runtime.mcpHub.closeAll();
      await runtime.memoryEngine.close();
      await runtime.store.close();
    }
  });

  test("protects custom MASTRA_API_PREFIX outside /api/* with Bearer auth", async () => {
    const runtime = createAgentServer(
      buildTestConfig({
        MASTRA_API_PREFIX: "/mastra-rpc",
        MASTRA_STUDIO_ENABLED: "false",
      }),
    );
    await runtime.ready;

    try {
      const unauth = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/mastra-rpc/agents", {
          headers: { Host: "127.0.0.1:3000" },
        }),
      );
      expect(unauth.status).toBe(401);

      const authed = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/mastra-rpc/agents", {
          headers: {
            Host: "127.0.0.1:3000",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(authed.status).toBe(200);

      // Studio disabled -> /studio/ returns 404
      const studioDisabled = await runtime.app.fetch(
        new Request("http://127.0.0.1:3000/studio/", {
          headers: { Host: "127.0.0.1:3000" },
        }),
      );
      expect(studioDisabled.status).toBe(404);
    } finally {
      await runtime.mcpHub.closeAll();
      await runtime.memoryEngine.close();
      await runtime.store.close();
    }
  });
});
