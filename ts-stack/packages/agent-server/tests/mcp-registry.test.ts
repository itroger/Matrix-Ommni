import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import {
  MatrixMCPHub,
  parseExternalMCPServersEnv,
} from "../src/mcp/mastra-mcp.ts";
import { registerWorkspaceRoutes } from "../src/routes/workspace-routes.ts";

async function run(command: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${stderr.trim()}`);
  }
}

describe("MatrixMCPHub (@mastra/mcp MCPServer + MCPClient)", () => {
  test("registers git.status and gates AppleScript tools behind the flag", () => {
    const disabled = new MatrixMCPHub({ enableAppleScripts: false });
    const disabledNames = disabled.listTools().map((tool) => tool.name);
    expect(disabledNames).toContain("git.status");
    expect(disabledNames.some((name) => name.startsWith("apple."))).toBe(false);

    const enabled = new MatrixMCPHub({ enableAppleScripts: true });
    const enabledNames = enabled.listTools().map((tool) => tool.name);
    expect(enabledNames).toContain("apple.notes.list");
    expect(enabledNames).toContain("apple.browser.open_url");

    // Official @mastra/mcp MCPServer metadata & Mastra registration
    const serverInfo = enabled.getMCPServer().getServerInfo();
    expect(serverInfo.id).toBe("matrix-builtin-mcp");
    expect(Object.keys(enabled.getMastraMCPServers())).toContain("matrix-builtin-mcp");
  });

  test("apple.app.open requires approval (medium) and browsers are allowlisted", () => {
    const hub = new MatrixMCPHub({ enableAppleScripts: true });
    const openApp = hub.listTools().find((tool) => tool.name === "apple.app.open");
    expect(openApp?.riskLevel).toBe("medium");

    // Browser tools document the allowlist in their JSON Schema description.
    const search = hub.listTools().find((tool) => tool.name === "apple.browser.search");
    const openUrl = hub.listTools().find((tool) => tool.name === "apple.browser.open_url");
    const searchProps = search?.inputSchema.properties as
      | Record<string, { description?: string }>
      | undefined;
    const openUrlProps = openUrl?.inputSchema.properties as
      | Record<string, { description?: string }>
      | undefined;
    expect(String(searchProps?.browser?.description)).toContain("白名单");
    expect(String(openUrlProps?.browser?.description)).toContain("白名单");
  });

  test("git.status inspects a real workspace without external helpers", async () => {
    const repo = mkdtempSync(join(tmpdir(), "matrix-mcp-git-"));
    try {
      await run(["git", "init", "-q"], repo);
      await run(["git", "config", "user.email", "test@example.com"], repo);
      await run(["git", "config", "user.name", "Matrix Test"], repo);
      writeFileSync(join(repo, "README.md"), "# Test\n");
      await run(["git", "add", "README.md"], repo);
      await run(["git", "commit", "-qm", "init"], repo);
      writeFileSync(join(repo, "untracked.txt"), "new\n");

      const hub = new MatrixMCPHub({
        enableAppleScripts: false,
        allowedWorkspaceRoots: [repo],
      });
      const result = (await hub.invokeTool("git.status", {
        workspacePath: repo,
      })) as { status: string };

      expect(result.status).toContain("untracked.txt");
      expect(result.status).toContain("## ");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("git.status fails closed without configured roots and rejects paths outside them", async () => {
    const repo = mkdtempSync(join(tmpdir(), "matrix-mcp-git-"));
    try {
      // No allowedWorkspaceRoots -> fail closed instead of inspecting anywhere.
      const unscoped = new MatrixMCPHub({ enableAppleScripts: false });
      await expect(
        unscoped.invokeTool("git.status", { workspacePath: repo }),
      ).rejects.toThrow(/no allowed workspace roots/);

      const hub = new MatrixMCPHub({
        enableAppleScripts: false,
        allowedWorkspaceRoots: [repo],
      });
      // Escape attempts via .. and absolute paths outside the roots are rejected.
      await expect(
        hub.invokeTool("git.status", { workspacePath: join(repo, "..") }),
      ).rejects.toThrow(/outside allowed roots/);
      await expect(
        hub.invokeTool("git.status", { workspacePath: "/etc" }),
      ).rejects.toThrow(/outside allowed roots/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("image.edit validates workspace containment and rejects sensitive files", async () => {
    const repo = mkdtempSync(join(tmpdir(), "matrix-mcp-img-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-mcp-img-outside-"));
    const editedPaths: string[][] = [];
    const fakeImageGen = {
      generate: async () => ({ path: "/tmp/gen.png" }),
      edit: async (input: { imagePaths: string[] }) => {
        editedPaths.push(input.imagePaths);
        return { path: "/tmp/edited.png" };
      },
      checkHealth: async () => ({ ok: true }),
    } as never;

    try {
      const validImg = join(repo, "photo.png");
      const envFile = join(repo, ".env");
      const outsideImg = join(outside, "secret.png");
      writeFileSync(validImg, "png");
      writeFileSync(envFile, "SECRET=1");
      writeFileSync(outsideImg, "png");

      const unscoped = new MatrixMCPHub({ enableAppleScripts: false, imageGen: fakeImageGen });
      await expect(
        unscoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [validImg] }),
      ).rejects.toThrow(/no allowed workspace roots/);

      const scoped = new MatrixMCPHub({
        enableAppleScripts: false,
        imageGen: fakeImageGen,
        allowedWorkspaceRoots: [repo],
      });
      await expect(
        scoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [outsideImg] }),
      ).rejects.toThrow(/outside allowed roots/);
      await expect(
        scoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [envFile] }),
      ).rejects.toThrow(/sensitive file/);

      await scoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [validImg] });
      expect(editedPaths).toEqual([[validImg]]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("mounts an external stdio MCPServer via official MCPClient and invokes tools end-to-end", async () => {
    const inlineServerCode = `
import { createTool } from "@mastra/core/tools";
import { MCPServer } from "@mastra/mcp";
import { z } from "zod";

const server = new MCPServer({
  id: "echo-test-server",
  name: "Echo Test Server",
  version: "1.0.0",
  tools: {
    ping: createTool({
      id: "ping",
      description: "Echoes a message back to the caller.",
      inputSchema: z.object({ message: z.string() }),
      execute: async (input) => ({ echoed: input.message }),
    }),
  },
});

await server.startStdio();
`;

    const hub = new MatrixMCPHub({ enableAppleScripts: false });
    try {
      const mounted = await hub.mountServer({
        id: "echo",
        command: process.execPath,
        // `bun -e` resolves bare imports from its cwd, so pin it to the
        // agent-server package regardless of where the test runner started.
        args: ["--cwd", join(import.meta.dir, ".."), "-e", inlineServerCode],
      });
      expect(mounted).toEqual(["echo.ping"]);

      const tool = hub.getTool("echo.ping");
      expect(tool).toBeDefined();
      expect(tool?.serverId).toBe("echo");
      // Third-party tools default to high risk unless explicitly lowered
      expect(tool?.riskLevel).toBe("high");

      // Official MCPClient proxy is also exposed for Mastra({ mcpServers })
      expect(Object.keys(hub.getMastraMCPServers())).toContain("echo");
      expect(hub.getExternalClient("echo")).toBeDefined();

      const servers = hub.listServers();
      const echoSummary = servers.find((s) => s.id === "echo");
      expect(echoSummary?.connected).toBe(true);
      expect(echoSummary?.transport).toBe("stdio");
      expect(echoSummary?.toolCount).toBe(1);

      const rawResult = await hub.invokeTool("echo.ping", { message: "hello-mastra" });
      expect(JSON.stringify(rawResult)).toContain("hello-mastra");

      const removed = await hub.unmountServer("echo");
      expect(removed).toBe(true);
      expect(hub.getTool("echo.ping")).toBeUndefined();
    } finally {
      await hub.closeAll();
    }
  });

  test("parseExternalMCPServersEnv supports array and record JSON formats for stdio and http", () => {
    const fromArray = parseExternalMCPServersEnv(
      JSON.stringify([
        { id: "fs", command: "npx", args: ["-y", "server-fs"], defaultRiskLevel: "medium" },
        { id: "remote", url: "https://example.com/mcp", headers: { Authorization: "Bearer x" } },
      ]),
    );
    expect(fromArray).toHaveLength(2);
    expect(fromArray[0]).toMatchObject({ id: "fs", command: "npx", defaultRiskLevel: "medium" });
    expect(fromArray[1]).toMatchObject({ id: "remote", url: "https://example.com/mcp" });

    const fromRecord = parseExternalMCPServersEnv(
      JSON.stringify({
        github: { url: "https://api.github.com/mcp" },
      }),
    );
    expect(fromRecord).toEqual([{ id: "github", url: "https://api.github.com/mcp" }]);
  });

  test("GET /api/mastra/matrix/mcp/tools and /api/mastra/matrix/mcp/servers expose MCPServer catalog", async () => {
    const app = new Hono();
    const config = loadCoreConfig({});
    const mcpHub = new MatrixMCPHub({ enableAppleScripts: false });
    registerWorkspaceRoutes(app, "/api/mastra/matrix", { config, mcpHub });

    const toolsRes = await app.request("/api/mastra/matrix/mcp/tools");
    expect(toolsRes.status).toBe(200);
    const toolsBody = (await toolsRes.json()) as { tools: Array<{ name: string }> };
    expect(toolsBody.tools.some((t) => t.name === "git.status")).toBe(true);

    const serversRes = await app.request("/api/mastra/matrix/mcp/servers");
    expect(serversRes.status).toBe(200);
    const serversBody = (await serversRes.json()) as {
      servers: Array<{ id: string; kind: string; connected: boolean }>;
    };
    expect(serversBody.servers).toEqual([
      expect.objectContaining({
        id: "matrix-builtin-mcp",
        kind: "builtin",
        connected: true,
      }),
    ]);

    await mcpHub.closeAll();
  });
});
