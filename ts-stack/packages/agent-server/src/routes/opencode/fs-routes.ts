import { createHash } from "node:crypto";
import { OpenCodeFsWriteRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import {
  assertProjectWorkspace,
  checkedDirectory,
  checkedFile,
  projectRoot,
  withApprovedProjectWrite,
} from "../../mastra/workspace/coding-policy.ts";
import { classifyOpenCodeErrorStatus } from "../../opencode/client/error-status.ts";
import { readJsonBody } from "../request-validation.ts";
import type { OpenCodeRouteContext } from "./shared.ts";

const MAX_FS_WRITE_BYTES = 10 * 1024 * 1024;
const MAX_FS_FIND_LIMIT = 200;
const MAX_FS_QUERY_LENGTH = 500;

/** OpenCode filesystem (`fs.find`, `fs.list`, `fs.read`, `fs.write`) endpoints. */
export function registerOpenCodeFsRoutes(
  app: Hono,
  basePath: string,
  ctx: OpenCodeRouteContext,
): void {
  const { store, opencodeEngine, resolveWorkspace, defaultWorkspace } = ctx;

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
    const workspace = ws.workspace ?? defaultWorkspace;
    try {
      const entries = await opencodeEngine.findFiles({
        query,
        ...(rawType ? { type: rawType as "file" | "directory" } : {}),
        ...(limit !== undefined ? { limit } : {}),
        workspacePath: workspace,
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
    const rawPath = c.req.query("path")?.trim();
    if (rawPath) {
      try {
        checkedDirectory(workspace, rawPath);
      } catch {
        return c.json({ error: "Path is protected or escapes the active workspace" }, 403);
      }
    }
    try {
      const entries = await opencodeEngine.listFiles({
        ...(rawPath ? { path: rawPath } : {}),
        ...(rawType ? { type: rawType as "file" | "directory" } : {}),
        ...(limit !== undefined ? { limit } : {}),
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
    try {
      checkedFile(workspace, rawPath);
    } catch {
      return c.json({ error: "Path is protected or escapes the active workspace" }, 403);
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
    try {
      checkedFile(workspace, parsed.data.path);
    } catch {
      return c.json({ error: "Path is protected or escapes the active workspace" }, 403);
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
    const sessionId = parsed.data.sessionId ?? c.req.query("sessionId")?.trim();
    if (!sessionId) {
      return c.json({ error: "sessionId is required for approved workspace writes" }, 400);
    }
    const session = await store.getSession(sessionId);
    if (!ctx.approvalGate || !session?.workspacePath) {
      return c.json({ error: "Approval gate or session unavailable" }, 403);
    }
    let root: string;
    let sessionRoot: string;
    try {
      root = assertProjectWorkspace(ctx.config, workspace);
      sessionRoot = projectRoot(ctx.config, session);
    } catch {
      return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
    }
    if (root !== sessionRoot) {
      return c.json({ error: "Workspace does not match the active session" }, 403);
    }
    try {
      const result = await withApprovedProjectWrite(
        {
          gate: ctx.approvalGate,
          sessionId,
          root,
          toolName: "opencode_fs_write",
          args: {
            path: parsed.data.path,
            encoding: parsed.data.encoding,
            byteLength,
            contentSha256: createHash("sha256").update(parsed.data.content).digest("hex"),
          },
          signal: c.req.raw.signal,
          engine: "opencode",
          validate: () => {
            checkedFile(root, parsed.data.path);
          },
        },
        () =>
          opencodeEngine.writeFile(
            parsed.data.path,
            parsed.data.content,
            parsed.data.encoding,
            root,
          ),
      );
      return c.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const policyRejected =
        c.req.raw.signal.aborted ||
        err instanceof DOMException ||
        /declined|protected project path|linked project path|escapes the active workspace|abort|cancel/i.test(
          message,
        );
      return c.json(
        { error: err instanceof Error ? err.message : "Failed to write workspace file" },
        policyRejected ? 403 : classifyOpenCodeErrorStatus(err),
      );
    }
  });
}
