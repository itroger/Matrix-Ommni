import { Hono } from "hono";
import { getAllowedWorkspaceRoots, resolveWorkspacePathInsideRoots, type CoreConfig } from "@matrix-agent/core-infra";
import { discover, references, skillFile } from "../workspace/capabilities.ts";
import { fileSuggestions } from "../workspace/file-suggestions.ts";
import { encodeBytesForJson } from "../workspace/file-encoding.ts";

export function registerCapabilityRoutes(app: Hono, base: string, config: CoreConfig) {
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
  routes.get("/commands", async c => {
    const items = await discover(c.get("root"), "commands");
    return c.json({ commands: items.map(({ name, description }) => ({ name, description })) });
  });
  routes.get("/skills", async c => c.json({ skills: await discover(c.get("root"), "skills") }));
  routes.get("/references", async c => c.json({ references: await references(c.get("root")) }));
  routes.get("/skills/:id/file", async c => {
    const path = c.req.query("path") ?? "";
    const bytes = await skillFile(c.get("root"), c.req.param("id"), path).catch(() => undefined);
    return bytes ? c.json({ path, ...encodeBytesForJson(bytes) }) : c.json({ error: "File unavailable" }, 404);
  });
  routes.get("/fs/:operation", async c => {
    const operation = c.req.param("operation");
    if (operation !== "list" && operation !== "find") return c.notFound();
    const query = operation === "find" ? c.req.query("query")?.trim() : undefined;
    const type = c.req.query("type");
    const limit = Number(c.req.query("limit") ?? 100);
    if ((operation === "find" && (!query || query.length > 500)) ||
        (type !== undefined && type !== "file" && type !== "directory") ||
        !Number.isInteger(limit) || limit < 1 || limit > 200) return c.json({ error: "Invalid search" }, 400);
    try {
      return c.json({ entries: await fileSuggestions(c.get("root"), { query, type, limit, path: c.req.query("path") }) });
    } catch { return c.json({ error: "Invalid workspace path" }, 403); }
  });
  app.route(base + "/capabilities", routes);
}
