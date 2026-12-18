import { SessionCommandRequestSchema, SessionSkillRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import { openCodeCommandTurnIntent, openCodeSkillResumeTurnIntent } from "../../turns/intent.ts";
import { projectRoot, withProjectWrite } from "../../workspace/coding-policy.ts";
import { readJsonBody, validateAttachments } from "../request-validation.ts";
import { classifyOpenCodeErrorStatus, type OpenCodeRouteContext } from "./shared.ts";

/** Session-scoped OpenCode native actions (`session.command`, `session.skill`). */
export function registerOpenCodeActionRoutes(
  app: Hono,
  basePath: string,
  ctx: OpenCodeRouteContext,
): void {
  const { config, store, opencodeEngine, turns } = ctx;

  app.post(`${basePath}/sessions/:id/command`, async (c) => {
    const sessionId = c.req.param("id");
    const admission = turns.beginMessageAdmission(sessionId);
    try {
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

      const attachmentError = validateAttachments(parsed.data.attachments);
      if (attachmentError) {
        return c.json({ error: attachmentError }, 400);
      }

      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      const assistantMessageId = crypto.randomUUID();
      const intent = openCodeCommandTurnIntent({ ...parsed.data, name: commandName });
      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() || undefined;

      try {
        await turns.waitForStopToSettle(session.id);
      } catch {
        // Fall through so enqueueIntent's own check rejects with 409.
      }
      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      const enqueued = await turns.enqueueIntent(session, intent, assistantMessageId, {
        clientRequestId: idempotencyKey,
        admission,
      });
      if (!enqueued.accepted) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      return c.json(
        {
          accepted: true as const,
          messageId: enqueued.messageId,
          mode: "code" as const,
          command: commandName,
          ...(enqueued.deduplicated ? { deduplicated: true } : {}),
        },
        202,
      );
    } finally {
      turns.endMessageAdmission(admission);
    }
  });

  app.post(`${basePath}/sessions/:id/skill`, async (c) => {
    const sessionId = c.req.param("id");
    const admission = turns.beginMessageAdmission(sessionId);
    try {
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
          const { opencodeSessionId } = await withProjectWrite(
            projectRoot(config, session),
            c.req.raw.signal,
            () => opencodeEngine.activateSkill(session, parsed.data),
          );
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

      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      const assistantMessageId = crypto.randomUUID();
      const intent = openCodeSkillResumeTurnIntent(parsed.data);
      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() || undefined;

      try {
        await turns.waitForStopToSettle(session.id);
      } catch {
        // Fall through so enqueueIntent's own check rejects with 409.
      }
      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      const enqueued = await turns.enqueueIntent(session, intent, assistantMessageId, {
        clientRequestId: idempotencyKey,
        admission,
      });
      if (!enqueued.accepted) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      return c.json(
        {
          activated: true as const,
          accepted: true as const,
          skillId: intent.skill.id,
          sessionId: session.id,
          messageId: enqueued.messageId,
          ...(enqueued.deduplicated ? { deduplicated: true } : {}),
        },
        202,
      );
    } finally {
      turns.endMessageAdmission(admission);
    }
  });
}
