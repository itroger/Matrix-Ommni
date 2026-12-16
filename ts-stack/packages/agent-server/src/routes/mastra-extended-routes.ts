import type { Hono } from "hono";
import { z } from "zod";
import type { MatrixMastraAuthProvider } from "../auth/mastra-auth.ts";
import type { MatrixMastraLoggerBundle } from "../logger/mastra-logger.ts";
import type { MatrixMemoryEngine } from "../memory/mastra-memory.ts";
import type { MatrixChatWorkspaceEngine } from "../workspace/mastra-workspace.ts";

const OmEventIngestRequestSchema = z.object({
  chunk: z.unknown().refine((value) => value !== undefined && value !== null, {
    message: "Missing required field: chunk",
  }),
  threadId: z.string().trim().min(1).optional(),
});

const AuthVerifyRequestSchema = z.object({
  token: z.string().optional(),
});

function parseQueryLimit(raw: string | undefined, fallback = 50, max?: number): number {
  const value = z.coerce.number().int().positive().safeParse(raw ?? fallback);
  if (!value.success) return fallback;
  return max ? Math.min(max, value.data) : value.data;
}

export interface MastraExtendedRoutesDeps {
  memoryEngine?: MatrixMemoryEngine;
  authProvider?: MatrixMastraAuthProvider;
  loggerBundle?: MatrixMastraLoggerBundle;
  chatWorkspaceEngine?: MatrixChatWorkspaceEngine;
}

/**
 * Registers Matrix-specific REST routes that complement the native `@mastra/hono`
 * `MastraServer` surface:
 * - Observational Memory event buffer (`@mastra/core/memory/om-events`)
 * - Mastra Auth provider & Logger status (`@mastra/core/auth`, `@mastra/core/logger`)
 * - Chat-mode-only Mastra Workspace / Skills (`@mastra/core/workspace`, `@mastra/core/skills`)
 */
export function registerMastraExtendedRoutes(
  app: Hono,
  basePath: string,
  deps: MastraExtendedRoutesDeps,
): void {
  if (deps.memoryEngine) {
    const memory = deps.memoryEngine;

    app.get(`${basePath}/memory/om/events`, (c) => {
      const threadId = c.req.query("threadId") || undefined;
      const limit = parseQueryLimit(c.req.query("limit"), 50, 256);
      return c.json({
        events: memory.omEvents.getRecentEvents({ threadId, limit }),
      });
    });

    app.post(`${basePath}/memory/om/events/ingest`, async (c) => {
      const parsed = OmEventIngestRequestSchema.safeParse(
        await c.req.json().catch(() => null),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const translated = memory.processOmStreamChunk(parsed.data.chunk, parsed.data.threadId);
      if (!translated) {
        return c.json({ translated: false, event: null }, 200);
      }
      return c.json({ translated: true, event: translated }, 201);
    });
  }

  if (deps.authProvider) {
    const auth = deps.authProvider;

    app.get(`${basePath}/mastra/auth/status`, (c) => c.json(auth.getStatus()));

    app.post(`${basePath}/mastra/auth/verify`, async (c) => {
      const parsed = AuthVerifyRequestSchema.safeParse(
        await c.req.json().catch(() => ({})),
      );
      if (!parsed.success) {
        return c.json({ error: parsed.error.flatten() }, 400);
      }
      const token = parsed.data.token ?? c.req.header("Authorization") ?? "";
      const user = await auth.authenticateToken(token, c.req.raw);
      if (!user) {
        return c.json({ authenticated: false, authorized: false, user: null }, 401);
      }
      const authorized = auth.authorizeUser(user, c.req.raw);
      return c.json({
        authenticated: true,
        authorized,
        user: auth.toMastraUser(user),
        resourceId: auth.mapUserToResourceId(user),
      });
    });
  }

  if (deps.loggerBundle) {
    const loggerBundle = deps.loggerBundle;
    app.get(`${basePath}/mastra/logs/status`, (c) => c.json(loggerBundle.getStatus()));
  }

  if (deps.chatWorkspaceEngine) {
    const chatWs = deps.chatWorkspaceEngine;

    app.get(`${basePath}/chat/workspace/status`, (c) => c.json(chatWs.getStatus()));

    app.get(`${basePath}/chat/workspace/skills`, async (c) => {
      const skills = await chatWs.listSkills();
      return c.json({ mode: "chat-only", skills });
    });

    app.post(`${basePath}/chat/workspace/init`, async (c) => {
      try {
        await chatWs.ensureInitialized();
        return c.json({ ok: true, status: chatWs.getStatus() });
      } catch (err) {
        return c.json(
          { error: err instanceof Error ? err.message : String(err) },
          500,
        );
      }
    });
  }
}
