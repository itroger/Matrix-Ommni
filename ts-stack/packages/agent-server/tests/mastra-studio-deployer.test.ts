import { describe, expect, test } from "bun:test";
import { CloudflareDeployer } from "@mastra/deployer-cloudflare";
import { NetlifyDeployer } from "@mastra/deployer-netlify";
import { VercelDeployer } from "@mastra/deployer-vercel";
import { PostgresStore } from "@mastra/pg";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { createAgentServer } from "../src/app.ts";
import { createMastraDeployer, describeMastraDeployer } from "../src/mastra/deployer.ts";

const TEST_TOKEN = "test-mastra-studio-token-12345";

function buildTestConfig(overrides: Record<string, string | undefined> = {}) {
  return loadCoreConfig({
    OMNI_HOST: "127.0.0.1",
    OMNI_PORT: "8080",
    OMNI_AUTH_TOKEN: TEST_TOKEN,
    DATABASE_URL: process.env.OMNI_PG_INTEGRATION_URL,
    MCP_ENABLE_APPLE_SCRIPTS: "false",
    ...overrides,
  });
}

describe("@mastra/deployer-* pluggable factory", () => {
  test("returns undefined and self-hosted-hono metadata when MASTRA_DEPLOYER=none", async () => {
    const config = buildTestConfig({ MASTRA_DEPLOYER: "none" });
    expect(await createMastraDeployer(config)).toBeUndefined();
    const info = describeMastraDeployer(config);
    expect(info.kind).toBe("none");
    expect(info.configured).toBe(false);
    expect(info.className).toBeNull();
    expect(info.runtime).toBe("self-hosted-hono");
  });

  test("creates VercelDeployer with configured options", async () => {
    const config = buildTestConfig({
      MASTRA_DEPLOYER: "vercel",
      MASTRA_DEPLOYER_VERCEL_MAX_DURATION: "120",
      MASTRA_DEPLOYER_VERCEL_MEMORY: "2048",
      MASTRA_DEPLOYER_VERCEL_REGIONS: "iad1, sfo1",
      MASTRA_DEPLOYER_VERCEL_STUDIO: "true",
    });
    const deployer = await createMastraDeployer(config);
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

  test("creates CloudflareDeployer with configured name & compatibility_date", async () => {
    const config = buildTestConfig({
      MASTRA_DEPLOYER: "cloudflare",
      MASTRA_DEPLOYER_CLOUDFLARE_NAME: "matrix-edge-worker",
      MASTRA_DEPLOYER_CLOUDFLARE_COMPATIBILITY_DATE: "2026-01-15",
    });
    const deployer = await createMastraDeployer(config);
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

  test("creates NetlifyDeployer with serverless or edge target", async () => {
    const config = buildTestConfig({
      MASTRA_DEPLOYER: "netlify",
      MASTRA_DEPLOYER_NETLIFY_TARGET: "edge",
    });
    const deployer = await createMastraDeployer(config);
    expect(deployer).toBeInstanceOf(NetlifyDeployer);

    const info = describeMastraDeployer(config);
    expect(info.kind).toBe("netlify");
    expect(info.configured).toBe(true);
    expect(info.className).toBe("NetlifyDeployer");
    expect(info.options).toEqual({ target: "edge" });
  });
});

describe("Self-built Hono + @mastra/hono MastraServer + Standalone Studio CLI integration", () => {
  test("mounts unified Mastra agents, workflows, OpenAPI, studio info, and enforces auth & CORS", async () => {
    const runtime = createAgentServer(
      buildTestConfig({
        MASTRA_DEPLOYER: "vercel",
      }),
    );
    await runtime.ready;

    try {
      // Unified Mastra shares the real @mastra/pg PostgresStore (and its pool/domains) with MatrixMemoryEngine
      const mastraStorage = runtime.mastra.getStorage();
      const memoryStorage = runtime.memoryEngine.storage as PostgresStore;
      expect(mastraStorage).toBeInstanceOf(PostgresStore);
      expect(mastraStorage?.id).toBe(memoryStorage.id);
      expect(mastraStorage?.stores).toBe(memoryStorage.stores as unknown);
      expect((mastraStorage as unknown as PostgresStore).pool).toBe(memoryStorage.pool);
      expect(mastraStorage?.getStore).toBeDefined();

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
        new Request("http://127.0.0.1:8080/api/mastra/agents", {
          headers: { Host: "127.0.0.1:8080" },
        }),
      );
      expect(unauthAgentsRes.status).toBe(401);

      // 2. Authorized /api/mastra/agents returns all unified agents + CORS header for standalone Studio (:4111)
      const agentsRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/api/mastra/agents", {
          headers: {
            Host: "127.0.0.1:8080",
            Origin: "http://localhost:4111",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(agentsRes.status).toBe(200);
      expect(agentsRes.headers.get("access-control-allow-origin")).toBe("http://localhost:4111");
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
        new Request("http://127.0.0.1:8080/api/mastra/workflows", {
          headers: {
            Host: "127.0.0.1:8080",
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
        new Request("http://127.0.0.1:8080/api/mastra/openapi.json", {
          headers: {
            Host: "127.0.0.1:8080",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(openapiRes.status).toBe(200);
      const openapiJson = (await openapiRes.json()) as { openapi?: string };
      expect(typeof openapiJson.openapi).toBe("string");

      // 5. Studio & deployer info endpoint
      const infoRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/api/mastra/matrix/mastra/studio/info", {
          headers: {
            Host: "127.0.0.1:8080",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(infoRes.status).toBe(200);
      const infoJson = (await infoRes.json()) as {
        studio: {
          mode: string;
          standalonePort: number;
          standaloneUrl: string;
          standaloneCommand: string;
        };
        serverAdapter: { package: string; apiPrefix: string };
        deployer: { kind: string; className: string };
      };
      expect(infoJson.studio.mode).toBe("standalone-cli");
      expect(infoJson.studio.standalonePort).toBe(4111);
      expect(infoJson.studio.standaloneUrl).toBe("http://localhost:4111");
      expect(infoJson.studio.standaloneCommand).toContain("mastra studio");
      expect(infoJson.serverAdapter.package).toBe("@mastra/hono");
      expect(infoJson.serverAdapter.apiPrefix).toBe("/api/mastra");
      expect(infoJson.deployer.kind).toBe("vercel");
      expect(infoJson.deployer.className).toBe("VercelDeployer");

      // 6. CORS preflight allows standalone Studio CLI header `x-mastra-client-type`
      const preflightRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/api/mastra/agents", {
          method: "OPTIONS",
          headers: {
            Host: "127.0.0.1:8080",
            Origin: "http://localhost:4111",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers":
              "authorization,x-mastra-client-type,x-mastra-dev-playground",
          },
        }),
      );
      expect(preflightRes.status).toBe(204);
      expect(preflightRes.headers.get("access-control-allow-origin")).toBe("http://localhost:4111");
      expect(preflightRes.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
        "x-mastra-client-type",
      );

      expect(preflightRes.headers.get("access-control-allow-credentials")).toBe("true");
      expect(preflightRes.headers.get("access-control-allow-headers")?.toLowerCase()).toContain(
        "x-mastra-dev-playground",
      );
      const capabilities = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/api/mastra/auth/capabilities", {
          headers: {
            Host: "127.0.0.1:8080",
            Origin: "http://localhost:4111",
            "x-mastra-dev-playground": "true",
          },
        }),
      );
      expect(capabilities.status).toBe(200);
      expect(capabilities.headers.get("access-control-allow-credentials")).toBe("true");

      expect(await capabilities.json()).not.toHaveProperty("user");
      for (const token of [TEST_TOKEN, "wrong"]) {
        const response = await runtime.app.fetch(
          new Request("http://127.0.0.1:8080/api/mastra/auth/capabilities", {
            headers: { Host: "127.0.0.1:8080", Authorization: `Bearer ${token}` },
          }),
        );
        const result = await response.json();
        if (token === TEST_TOKEN)
          expect(result).toHaveProperty("user.name", "Matrix Local Operator");
        else expect(result).not.toHaveProperty("user");
      }

      // 7. Embedded Studio static hosting is not mounted on the main server
      const studioRes = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/studio/", {
          headers: { Host: "127.0.0.1:8080" },
        }),
      );
      expect(studioRes.status).toBe(404);
    } finally {
      await runtime.close();
    }
  });

  test("protects custom MASTRA_API_PREFIX outside /api/* with Bearer auth", async () => {
    const runtime = createAgentServer(
      buildTestConfig({
        MASTRA_API_PREFIX: "/mastra-rpc",
      }),
    );
    await runtime.ready;

    try {
      const unauth = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/mastra-rpc/agents", {
          headers: { Host: "127.0.0.1:8080" },
        }),
      );
      expect(unauth.status).toBe(401);

      const authed = await runtime.app.fetch(
        new Request("http://127.0.0.1:8080/mastra-rpc/agents", {
          headers: {
            Host: "127.0.0.1:8080",
            Authorization: `Bearer ${TEST_TOKEN}`,
          },
        }),
      );
      expect(authed.status).toBe(200);
    } finally {
      await runtime.close();
    }
  });
});
