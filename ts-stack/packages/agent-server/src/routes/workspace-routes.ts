import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Hono } from "hono";
import type { CoreConfig, MCPRegistry } from "@matrix-agent/core-infra";

export interface WorkspaceRoutesDeps {
  config: CoreConfig;
  mcpRegistry: MCPRegistry;
}

/**
 * Registers local workspace directory discovery, native macOS Finder picker,
 * and MCP tool discovery endpoints.
 */
export function registerWorkspaceRoutes(app: Hono, deps: WorkspaceRoutesDeps): void {
  const { config, mcpRegistry } = deps;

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
}
