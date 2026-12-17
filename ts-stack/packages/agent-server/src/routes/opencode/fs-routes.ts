import { isSensitiveFilePath, resolveInsideRoot } from "@matrix-agent/core-infra";
import { OpenCodeFsWriteRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import { checkedFile, withProjectWrite } from "../../workspace/coding-policy.ts";
import { readJsonBody } from "../request-validation.ts";
import { classifyOpenCodeErrorStatus, type OpenCodeRouteContext } from "./shared.ts";

const MAX_FS_WRITE_BYTES = 10 * 1024 * 1024;
const MAX_FS_FIND_LIMIT = 200;
const MAX_FS_QUERY_LENGTH = 500;

/** OpenCode filesystem (`fs.find`, `fs.list`, `fs.read`, `fs.write`) endpoints. */
export function registerOpenCodeFsRoutes(
  app: Hono,
  basePath: string,
  ctx: OpenCodeRouteContext,
): void {
  const { opencodeEngine, resolveWorkspace, defaultWorkspace } = ctx;

  app.get(`${basePath}/opencode/fs/find`, async (c) => {
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const query = c.req.query("query")?.trim() ?? "";
    if (!query || query.length > MAX_FS_QUERY_LENGTH) {
      return c.json(
        { error: `query must be between 1 and ${MAX_FS_QUERY_LENGTH} characters` },
        400,
      );
    }
    const rawType = c.req.query("type")?.trim();
    if (rawType && rawType !== "file" && rawType !== "directory") {
      return c.json({ error: 'type must be "file" or "directory"' }, 400);
    }
    const rawLimit = c.req.query("limit")?.trim();
    let limit: number | undefined;
    if (rawLimit) {
      const parsedLimit = Number(rawLimit);
      if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > MAX_FS_FIND_LIMIT) {
        return c.json(
          { error: `limit must be an integer between 1 and ${MAX_FS_FIND_LIMIT}` },
          400,
        );
      }
      limit = parsedLimit;
    }
    try {
      const entries = await opencodeEngine.findFiles({
        query,
        ...(rawType ? { type: rawType as "file" | "directory" } : {}),
        ...(limit !== undefined ? { limit } : {}),
        workspacePath: ws.workspace ?? defaultWorkspace,
      });
      return c.json({ entries });
    } catch (err) {
      const status = classifyOpenCodeErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to search workspace files" },
        status,
      );
    }
  });

  app.get(`${basePath}/opencode/fs/list`, async (c) => {
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const workspace = ws.workspace ?? defaultWorkspace;
    const rawPath = c.req.query("path")?.trim();
    if (rawPath) {
      try {
        resolveInsideRoot(workspace, rawPath);
      } catch {
        return c.json({ error: "Path escapes the active workspace" }, 403);
      }
    }
    try {
      const entries = await opencodeEngine.listFiles({
        ...(rawPath ? { path: rawPath } : {}),
        workspacePath: workspace,
      });
      return c.json({ entries });
    } catch (err) {
      const status = classifyOpenCodeErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to list workspace files" },
        status,
      );
    }
  });

  app.get(`${basePath}/opencode/fs/read`, async (c) => {
    const ws = resolveWorkspace(c.req.query("workspace"));
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const workspace = ws.workspace ?? defaultWorkspace;
    const rawPath = c.req.query("path")?.trim() ?? "";
    if (!rawPath) {
      return c.json({ error: "path query parameter is required" }, 400);
    }
    let resolvedPath: string;
    try {
      resolvedPath = resolveInsideRoot(workspace, rawPath);
    } catch {
      return c.json({ error: "Path escapes the active workspace" }, 403);
    }
    if (isSensitiveFilePath(rawPath) || isSensitiveFilePath(resolvedPath)) {
      return c.json({ error: "Access to sensitive files is not permitted" }, 403);
    }
    try {
      const file = await opencodeEngine.readFile(rawPath, workspace);
      return c.json(file);
    } catch (err) {
      const status = classifyOpenCodeErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to read workspace file" },
        status,
      );
    }
  });

  app.post(`${basePath}/opencode/fs/write`, async (c) => {
    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = OpenCodeFsWriteRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    const ws = resolveWorkspace(parsed.data.workspace);
    if (!ws.ok) {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    const workspace = ws.workspace ?? defaultWorkspace;
    let resolvedPath: string;
    try {
      resolvedPath = resolveInsideRoot(workspace, parsed.data.path);
    } catch {
      return c.json({ error: "Path escapes the active workspace" }, 403);
    }
    if (isSensitiveFilePath(parsed.data.path) || isSensitiveFilePath(resolvedPath)) {
      return c.json({ error: "Writing sensitive files is not permitted" }, 403);
    }
    const byteLength = Buffer.byteLength(
      parsed.data.content,
      parsed.data.encoding === "base64" ? "base64" : "utf8",
    );
    if (byteLength > MAX_FS_WRITE_BYTES) {
      return c.json(
        { error: `File payload exceeds maximum allowed size of ${MAX_FS_WRITE_BYTES} bytes` },
        400,
      );
    }
    try {
      const result = await withProjectWrite(workspace, c.req.raw.signal, async () => {
        checkedFile(workspace, parsed.data.path);
        return opencodeEngine.writeFile(
          parsed.data.path,
          parsed.data.content,
          parsed.data.encoding,
          workspace,
        );
      });
      return c.json(result);
    } catch (err) {
      const status = classifyOpenCodeErrorStatus(err);
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to write workspace file" },
        status,
      );
    }
  });
}
