import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { isSensitiveFilePath } from "@matrix-agent/core-infra";
import type { Hono } from "hono";
import { checkedFile } from "../../mastra/workspace/coding-policy.ts";
import { classifyOpenCodeErrorStatus } from "../../opencode/client/error-status.ts";
import { isSafeRelativeSkillPath, type OpenCodeRouteContext } from "./shared.ts";

/** OpenCode command, skill, and reference discovery endpoints. */
export function registerOpenCodeDiscoveryRoutes(
  app: Hono,
  basePath: string,
  ctx: OpenCodeRouteContext,
): void {
  const { opencodeEngine, resolveWorkspace, defaultWorkspace } = ctx;

  app.get(`${basePath}/opencode/commands`, async (c) => {
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const commands = await opencodeEngine.listCommands(ws.workspace);
    return c.json({ commands });
  });

  app.get(`${basePath}/opencode/skills`, async (c) => {
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const skills = await opencodeEngine.listSkills(ws.workspace);
    return c.json({ skills });
  });

  app.get(`${basePath}/opencode/skills/:skillId/file`, async (c) => {
    const skillId = c.req.param("skillId")?.trim();
    if (!skillId) {
      return c.json({ error: "skillId is required" }, 400);
    }
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const rawPath = c.req.query("path")?.trim() ?? "";
    if (!rawPath) {
      return c.json({ error: "path query parameter is required" }, 400);
    }
    if (!isSafeRelativeSkillPath(rawPath)) {
      return c.json({ error: "Skill file path must be a safe relative path" }, 403);
    }
    if (isSensitiveFilePath(rawPath)) {
      return c.json({ error: "Access to sensitive files is not permitted" }, 403);
    }
    const workspaceRoot = ws.workspace ?? defaultWorkspace;
    try {
      const skills = await opencodeEngine.listSkills(ws.workspace);
      const skill = skills.find((item) => item.id === skillId);
      if (skill?.path) {
        const relativeDir = relative(workspaceRoot, dirname(skill.path));
        if (
          relativeDir !== ".." &&
          !relativeDir.startsWith(`..${sep}`) &&
          !isAbsolute(relativeDir)
        ) {
          checkedFile(workspaceRoot, join(relativeDir, rawPath));
        }
      }
    } catch {
      return c.json({ error: "Skill file path is protected or escapes the workspace" }, 403);
    }
    try {
      const file = await opencodeEngine.readSkillFile(skillId, rawPath, ws.workspace);
      return c.json(file);
    } catch (err) {
      const status = classifyOpenCodeErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to read skill file" },
        status,
      );
    }
  });

  app.get(`${basePath}/opencode/references`, async (c) => {
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const references = await opencodeEngine.listReferences(ws.workspace);
    return c.json({ references });
  });
}
