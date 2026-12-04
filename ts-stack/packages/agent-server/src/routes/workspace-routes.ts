import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Hono } from "hono";
import {
  assertPathInsideRoots,
  type CoreConfig,
  type MCPRegistry,
} from "@matrix-agent/core-infra";

export interface WorkspaceRoutesDeps {
  config: CoreConfig;
  mcpRegistry: MCPRegistry;
}

function expandUserPath(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

/**
 * Registers local workspace directory discovery, native macOS Finder picker,
 * and MCP tool discovery endpoints.
 */
export function registerWorkspaceRoutes(app: Hono, deps: WorkspaceRoutesDeps): void {
  const { config, mcpRegistry } = deps;

  // The browser may only traverse $HOME by default. Deployments that keep
  // projects elsewhere can add roots through OMNI_WORKSPACE_ROOTS.
  const allowedRoots = (
    config.OMNI_WORKSPACE_ROOTS.length > 0
      ? config.OMNI_WORKSPACE_ROOTS
      : [homedir()]
  ).map((root) => resolve(expandUserPath(root)));

  const isInsideAllowedRoots = (target: string): boolean => {
    try {
      assertPathInsideRoots(allowedRoots, target);
      return true;
    } catch {
      return false;
    }
  };

  const configuredDefaultWorkspace = resolve(
    expandUserPath(config.OPENCODE_DEFAULT_WORKSPACE),
  );
  const defaultWorkspace = isInsideAllowedRoots(configuredDefaultWorkspace)
    ? configuredDefaultWorkspace
    : allowedRoots[0]!;

  app.get("/api/v1/workspaces", (c) => {
    const rawDir = c.req.query("dir")?.trim();
    let initialDir: string;

    if (rawDir) {
      initialDir = resolve(expandUserPath(rawDir));
      if (!isInsideAllowedRoots(initialDir)) {
        return c.json({ error: "Directory is outside allowed workspace roots" }, 403);
      }
    } else {
      initialDir = dirname(defaultWorkspace);
      if (!isInsideAllowedRoots(initialDir)) initialDir = defaultWorkspace;
    }

    const targetDir =
      existsSync(initialDir) && statSync(initialDir).isDirectory()
        ? initialDir
        : defaultWorkspace;
    const parent = dirname(targetDir);
    const parentDir =
      parent !== targetDir && isInsideAllowedRoots(parent) ? parent : null;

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
      if (!isInsideAllowedRoots(picked)) {
        return c.json(
          { error: "Selected folder is outside allowed workspace roots" },
          403,
        );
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
