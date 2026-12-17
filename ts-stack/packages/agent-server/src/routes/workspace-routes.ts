import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Mastra } from "@mastra/core";
import type { RequestContext } from "@mastra/core/request-context";
import type { Hono } from "hono";
import {
  expandUserPath,
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  type CoreConfig,
} from "@matrix-agent/core-infra";
import { createTurnRequestContext } from "../mastra/context/turn-context.ts";
import type { MatrixMCPHub } from "../mcp/mastra-mcp.ts";
import type { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";

export interface WorkspaceRoutesDeps {
  config: CoreConfig;
  mcpHub: MatrixMCPHub;
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
  /** Unified Mastra runtime; the `matrixChat` Agent owns native skill discovery. */
  mastra?: Mastra;
}

/**
 * Registers local workspace directory discovery, native macOS Finder picker,
 * and MCP tool/server discovery endpoints.
 *
 * All endpoints live under the dynamic `basePath` prefix (default
 * `/api/mastra/matrix`, derived from `MASTRA_API_PREFIX`).
 */
export function registerWorkspaceRoutes(app: Hono, basePath: string, deps: WorkspaceRoutesDeps): void {
  const { config, mcpHub, chatWorkspaceEngine, mastra } = deps;

  // The browser may only traverse $HOME by default. Deployments that keep
  // projects elsewhere can add roots through OMNI_WORKSPACE_ROOTS.
  const allowedRoots = getAllowedWorkspaceRoots(config);

  const configuredDefaultWorkspace = resolve(
    expandUserPath(config.OPENCODE_DEFAULT_WORKSPACE),
  );
  const defaultWorkspace = isInsideAllowedRoots(allowedRoots, configuredDefaultWorkspace)
    ? configuredDefaultWorkspace
    : allowedRoots[0]!;

  app.get(`${basePath}/workspaces`, (c) => {
    const rawDir = c.req.query("dir")?.trim();
    let initialDir: string;

    if (rawDir) {
      initialDir = resolve(expandUserPath(rawDir));
      if (!isInsideAllowedRoots(allowedRoots, initialDir)) {
        return c.json({ error: "Directory is outside allowed workspace roots" }, 403);
      }
    } else {
      initialDir = dirname(defaultWorkspace);
      if (!isInsideAllowedRoots(allowedRoots, initialDir)) initialDir = defaultWorkspace;
    }

    const targetDir =
      existsSync(initialDir) && statSync(initialDir).isDirectory()
        ? initialDir
        : defaultWorkspace;
    const parent = dirname(targetDir);
    const parentDir =
      parent !== targetDir && isInsideAllowedRoots(allowedRoots, parent) ? parent : null;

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

  app.post(`${basePath}/workspaces/pick`, async (c) => {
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
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // Process may have already exited.
        }
      }, 60_000);
      let stdout = "";
      let exitCode = 1;
      try {
        const [out, , code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        stdout = out;
        exitCode = code;
      } finally {
        clearTimeout(timer);
      }
      if (timedOut) {
        return c.json({ path: null, cancelled: true, timedOut: true });
      }
      if (exitCode !== 0) {
        return c.json({ path: null, cancelled: true });
      }
      const picked = stdout.trim().replace(/\/+$/, "");
      if (!picked) {
        return c.json({ path: null, cancelled: true });
      }
      if (!isInsideAllowedRoots(allowedRoots, picked)) {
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

  app.get(`${basePath}/mcp/tools`, (c) => {
    const tools = mcpHub.listTools().map((t) => ({
      name: t.name,
      serverId: t.serverId,
      description: t.description,
      riskLevel: t.riskLevel,
      inputSchema: t.inputSchema,
    }));
    return c.json({ tools });
  });

  app.get(`${basePath}/mcp/servers`, (c) => {
    return c.json({ servers: mcpHub.listServers() });
  });

  if (chatWorkspaceEngine || mastra) {
    app.get(`${basePath}/chat/workspace/skills`, async (c) => {
      const agent = mastra?.getAgent("matrixChat");
      if (!agent) return c.json({ mode: "chat-only", skills: [] });
      await chatWorkspaceEngine?.ensureInitialized().catch(() => {});
      const requestContext = createTurnRequestContext({
        sessionId: "workspace-skills",
        modelTier: "local",
        resolved: {
          provider: "mlx",
          modelId: "workspace-skills",
          isLocal: true,
          model: {} as never,
        },
        instructions: "",
        pupAutoImage: false,
        enableTools: true,
      });
      const listed = await agent.listSkills({
        requestContext: requestContext as unknown as RequestContext,
      });
      const skills = listed.map((skill) => {
        const inline = skill.path.startsWith("inline/");
        return {
          name: skill.name,
          description: skill.description,
          source: inline ? ("inline" as const) : ("workspace" as const),
          ...(inline ? {} : { path: skill.path }),
        };
      });
      return c.json({ mode: "chat-only", skills });
    });
  }
}
