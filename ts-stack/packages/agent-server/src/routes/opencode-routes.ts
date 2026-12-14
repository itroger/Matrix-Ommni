import { resolve } from "node:path";
import { checkedFile, projectRoot, withProjectWrite } from "../workspace/coding-policy.ts";
import type { Context, Hono } from "hono";
import {
  OpenCodeFsWriteRequestSchema,
  SessionCommandRequestSchema,
  SessionSkillRequestSchema,
} from "@matrix-agent/shared-types";
import {
  expandUserPath,
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  isSensitiveFilePath,
  resolveInsideRoot,
  resolveWorkspacePathInsideRoots,
  type CoreConfig,
  type MatrixPostgresStore,
} from "@matrix-agent/core-infra";
import type { OpenCodeV2Engine } from "../engines/opencode-engine.ts";
import type { SessionTurnQueue } from "../turns/turn-queue.ts";

export interface OpenCodeRoutesDeps {
  config: CoreConfig;
  store: MatrixPostgresStore;
  opencodeEngine: OpenCodeV2Engine;
  turns: SessionTurnQueue;
}

const MAX_FS_WRITE_BYTES = 10 * 1024 * 1024;
const MAX_FS_FIND_LIMIT = 200;
const MAX_FS_QUERY_LENGTH = 500;
const MAX_ATTACHMENT_BASE64_LENGTH = 15 * 1024 * 1024;
const MAX_TOTAL_ATTACHMENTS_BASE64_LENGTH = 30 * 1024 * 1024;
const SAFE_MIME_REGEX =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i;

async function readJsonBody(c: Context): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

function isSafeRelativeSkillPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  if (trimmed.includes("\0")) return false;
  if (/^([\\/]|~\/|[a-zA-Z]:[\\/])/.test(trimmed)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) return false;
  return true;
}

function classifyOpenCodeErrorStatus(err: unknown): 404 | 409 | 502 | 503 {
  if (err && typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (status === 404) return 404;
    if (status === 409) return 409;
    if (status === 503) return 503;
    const tag = String((err as { _tag?: unknown; name?: unknown })._tag ?? (err as { name?: unknown }).name ?? "");
    if (/NotFound/i.test(tag)) return 404;
    if (/Conflict/i.test(tag)) return 409;
    if (/ServiceUnavailable/i.test(tag)) return 503;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) return 404;
  if (/unavailable|ECONNREFUSED/i.test(msg)) return 503;
  return 502;
}

/**
 * Registers OpenCode 2.x capability discovery & filesystem endpoints
 * (`command`, `skill`, `reference`, `fs`) plus session-scoped `session.command`
 * and `session.skill` actions.
 *
 * OPENCODE_DELEGATION controls Mastra tools. Only the global
 * OPENCODE_ENABLED switch disables these native client endpoints.
 *
 * All endpoints live under the dynamic `basePath` prefix (default
 * `/api/mastra/matrix`, derived from `MASTRA_API_PREFIX`).
 */
export function registerOpenCodeRoutes(app: Hono, basePath: string, deps: OpenCodeRoutesDeps): void {
  const { config, store, opencodeEngine, turns } = deps;

  if (config.OPENCODE_ENABLED === false) {
    for (const path of ["opencode/*", "sessions/:id/command", "sessions/:id/skill"]) {
      app.all(`${basePath}/${path}`, (c) => c.json({ error: "OpenCode disabled" }, 503));
    }
    return;
  }

  const allowedRoots = getAllowedWorkspaceRoots(config);
  const configuredDefaultWorkspace = resolve(expandUserPath(config.OPENCODE_DEFAULT_WORKSPACE));
  const defaultWorkspace = isInsideAllowedRoots(allowedRoots, configuredDefaultWorkspace)
    ? configuredDefaultWorkspace
    : allowedRoots[0]!;

  const resolveWorkspace = (rawWorkspace?: string): { ok: true; workspace?: string } | { ok: false } => {
    const trimmed = rawWorkspace?.trim();
    if (!trimmed) return { ok: true, workspace: undefined };
    const resolved = resolveWorkspacePathInsideRoots(allowedRoots, trimmed);
    if (!resolved) return { ok: false };
    return { ok: true, workspace: resolved };
  };

  // ---------------------------------------------------------------------------
  // Command, Skill & Reference Discovery
  // ---------------------------------------------------------------------------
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

  // ---------------------------------------------------------------------------
  // OpenCode Filesystem (`fs.find`, `fs.list`, `fs.read`, `fs.write`)
  // ---------------------------------------------------------------------------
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
        return opencodeEngine.writeFile(parsed.data.path, parsed.data.content, parsed.data.encoding, workspace);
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

  // ---------------------------------------------------------------------------
  // Session-Scoped OpenCode Actions (`session.command`, `session.skill`)
  // ---------------------------------------------------------------------------
  app.post(`${basePath}/sessions/:id/command`, async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);
    if (!session.workspacePath) return c.json({ error: "请先选择项目工作区" }, 400);

    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = SessionCommandRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    const commandName = parsed.data.name.replace(/^\/+/, "").trim();
    if (!commandName) {
      return c.json({ error: "Command name must not be empty" }, 400);
    }

    let totalAttachmentBytes = 0;
    for (const attachment of parsed.data.attachments ?? []) {
      const mime = attachment.mime.trim();
      if (!SAFE_MIME_REGEX.test(mime)) {
        return c.json({ error: `Invalid attachment MIME type: ${attachment.mime}` }, 400);
      }
      if (mime.toLowerCase() === "image/svg+xml") {
        return c.json({ error: "SVG attachments are not permitted" }, 400);
      }
      if (attachment.data.length > MAX_ATTACHMENT_BASE64_LENGTH) {
        return c.json(
          { error: `Attachment "${attachment.name}" exceeds maximum allowed size` },
          400,
        );
      }
      totalAttachmentBytes += attachment.data.length;
      if (totalAttachmentBytes > MAX_TOTAL_ATTACHMENTS_BASE64_LENGTH) {
        return c.json({ error: "Total attachments size exceeds maximum allowed limit" }, 400);
      }
    }

    const displayContent = parsed.data.text.trim()
      ? `/${commandName} ${parsed.data.text}`
      : `/${commandName}`;
    const assistantMessageId = crypto.randomUUID();
    const commandInput = { ...parsed.data, name: commandName };

    try {
      await turns.waitForStopToSettle(session.id);
    } catch {
      // Fall through so enqueueCustom's own check rejects with 409.
    }

    const accepted = turns.enqueueCustom(
      session.id,
      { content: displayContent, platform: commandInput.platform },
      assistantMessageId,
      {
        appendUserMessage: async (currentSession) => {
          await store.appendMessage({
            sessionId: currentSession.id,
            role: "user",
            mode: "code",
            platform: commandInput.platform,
            content: displayContent,
            metadata: {
              engine: "opencode",
              turnId: assistantMessageId,
              executionScope: "persistent",
              opencodeCommand: { name: commandName, text: commandInput.text },
              ...(commandInput.context ? { context: commandInput.context } : {}),
              ...(commandInput.attachments?.length ? { attachments: commandInput.attachments } : {}),
            },
          });
        },
        runTurn: (currentSession, msgId, signal) =>
          withProjectWrite(projectRoot(config, currentSession), signal, () =>
            opencodeEngine.handleCommand(currentSession, commandInput, msgId, signal)),
      },
    );

    if (!accepted) {
      return c.json(
        { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
        409,
      );
    }

    return c.json(
      {
        accepted: true as const,
        messageId: assistantMessageId,
        mode: "code" as const,
        command: commandName,
      },
      202,
    );
  });

  app.post(`${basePath}/sessions/:id/skill`, async (c) => {
    const sessionId = c.req.param("id");
    const session = await store.getSession(sessionId);
    if (!session) return c.json({ error: "Session not found" }, 404);
    if (!session.workspacePath) return c.json({ error: "请先选择项目工作区" }, 400);

    const body = await readJsonBody(c);
    if (!body.ok) return c.json({ error: "Invalid JSON body" }, 400);
    const parsed = SessionSkillRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }

    if (!parsed.data.resume) {
      try {
        const { opencodeSessionId } = await withProjectWrite(projectRoot(config, session), c.req.raw.signal,
          () => opencodeEngine.activateSkill(session, parsed.data));
        return c.json({
          activated: true as const,
          skillId: parsed.data.id,
          sessionId: session.id,
          opencodeSessionId,
        });
      } catch (err) {
        const status = classifyOpenCodeErrorStatus(err);
        return c.json(
          { error: err instanceof Error ? err.message : "Failed to activate skill" },
          status,
        );
      }
    }

    const skillInput = parsed.data;
    const displayContent = `[skill] ${skillInput.id}`;
    const assistantMessageId = crypto.randomUUID();

    try {
      await turns.waitForStopToSettle(session.id);
    } catch {
      // Fall through so enqueueCustom's own check rejects with 409.
    }

    const accepted = turns.enqueueCustom(
      session.id,
      { content: displayContent, platform: skillInput.platform },
      assistantMessageId,
      {
        appendUserMessage: async (currentSession) => {
          await store.appendMessage({
            sessionId: currentSession.id,
            role: "user",
            mode: "code",
            platform: skillInput.platform,
            content: displayContent,
            metadata: {
              engine: "opencode",
              turnId: assistantMessageId,
              executionScope: "persistent",
              opencodeSkill: { id: skillInput.id, resume: true },
            },
          });
        },
        runTurn: (currentSession, msgId, signal) =>
          withProjectWrite(projectRoot(config, currentSession), signal, () =>
            opencodeEngine.handleSkillResume(currentSession, skillInput, msgId, signal)),
      },
    );

    if (!accepted) {
      return c.json(
        { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
        409,
      );
    }

    return c.json(
      {
        activated: true as const,
        accepted: true as const,
        skillId: skillInput.id,
        sessionId: session.id,
        messageId: assistantMessageId,
      },
      202,
    );
  });
}
