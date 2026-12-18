import {
  type CoreConfig,
  getAllowedWorkspaceRoots,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { discover, references, skillFile } from "../mastra/workspace/capabilities.ts";
import { checkedDirectory } from "../mastra/workspace/coding-policy.ts";
import { encodeBytesForJson } from "../mastra/workspace/file-encoding.ts";
import { fileSuggestions } from "../mastra/workspace/file-suggestions.ts";
import { classifyOpenCodeErrorStatus } from "../opencode/client/error-status.ts";
import type { OpenCodeV2Engine } from "../opencode/execution/engine.ts";

export function registerCapabilityRoutes(
  app: Hono,
  base: string,
  config: CoreConfig,
  opencodeEngine?: OpenCodeV2Engine,
) {
  const roots = getAllowedWorkspaceRoots(config);
  const routes = new Hono<{ Variables: { root: string } }>();
  routes.use("*", async (c, next) => {
    const path = c.req.query("workspace")?.trim();
    if (!path) return c.json({ error: "Select a project workspace" }, 400);
    const root = resolveWorkspacePathInsideRoots(roots, path);
    if (!root) return c.json({ error: "Workspace outside allowed roots" }, 403);
    c.set("root", root);
    await next();
  });
  routes.get("/commands", async (c) => {
    const items = await discover(c.get("root"), "commands");
    return c.json({ commands: items.map(({ name, description }) => ({ name, description })) });
  });
  routes.get("/skills", async (c) => c.json({ skills: await discover(c.get("root"), "skills") }));
  routes.get("/references", async (c) => c.json({ references: await references(c.get("root")) }));
  routes.get("/skills/:id/file", async (c) => {
    const path = c.req.query("path") ?? "";
    const bytes = await skillFile(c.get("root"), c.req.param("id"), path).catch(() => undefined);
    return bytes
      ? c.json({ path, ...encodeBytesForJson(bytes) })
      : c.json({ error: "File unavailable" }, 404);
  });
  routes.get("/fs/:operation", async (c) => {
    const operation = c.req.param("operation");
    if (operation !== "list" && operation !== "find") return c.notFound();
    const query = operation === "find" ? c.req.query("query")?.trim() : undefined;
    const type = c.req.query("type");
    const limit = Number(c.req.query("limit") ?? 100);
    if (
      (operation === "find" && (!query || query.length > 500)) ||
      (type !== undefined && type !== "file" && type !== "directory") ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 200
    )
      return c.json({ error: "Invalid search" }, 400);
    const root = c.get("root");
    const rawPath = c.req.query("path")?.trim();
    if (rawPath) {
      try {
        checkedDirectory(root, rawPath);
      } catch {
        return c.json({ error: "Invalid workspace path" }, 403);
      }
    }
    try {
      // OpenCode's file.find has no path scoping; keep local semantics for an
      // explicit path scoped search, otherwise unify on the Engine fallback.
      const entries =
        opencodeEngine && !(operation === "find" && rawPath)
          ? operation === "find"
            ? await opencodeEngine.findFiles({
                query: query ?? "",
                ...(type ? { type: type as "file" | "directory" } : {}),
                limit,
                workspacePath: root,
              })
            : await opencodeEngine.listFiles({
                ...(rawPath ? { path: rawPath } : {}),
                ...(type ? { type: type as "file" | "directory" } : {}),
                limit,
                workspacePath: root,
              })
          : await fileSuggestions(root, {
              ...(query !== undefined ? { query } : {}),
              ...(type ? { type: type as "file" | "directory" } : {}),
              limit,
              ...(rawPath ? { path: rawPath } : {}),
            });
      return c.json({ entries });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Invalid workspace path" },
        classifyOpenCodeErrorStatus(err),
      );
    }
  });
  app.route(base + "/capabilities", routes);
}
