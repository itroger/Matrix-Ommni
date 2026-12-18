import { SessionCommandRequestSchema, SessionSkillRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import {
  approveProjectAction,
  projectRoot,
  withApprovedProjectWrite,
} from "../../mastra/workspace/coding-policy.ts";
import { classifyOpenCodeErrorStatus } from "../../opencode/client/error-status.ts";
import { openCodeCommandTurnIntent, openCodeSkillResumeTurnIntent } from "../../turns/intent.ts";
import { IdempotencyConflictError, SessionBusyError } from "../../turns/turn-queue.ts";
import { readJsonBody, validateAttachments } from "../request-validation.ts";
import type { OpenCodeRouteContext } from "./shared.ts";

class OpenCodeApprovalError extends Error {
  constructor(readonly cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "OpenCodeApprovalError";
  }
}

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

      let root: string;
      try {
        root = projectRoot(config, session);
      } catch {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
      if (!ctx.approvalGate) {
        return c.json({ error: "Approval gate unavailable" }, 403);
      }

      if (admission.cancelled) {
        return c.json(
          { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
          409,
        );
      }

      const assistantMessageId = crypto.randomUUID();
      const intent = openCodeCommandTurnIntent({ ...parsed.data, name: commandName }, root);
      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() || undefined;

      let enqueued: Awaited<ReturnType<typeof turns.enqueueIntent>>;
      try {
        enqueued = await turns.enqueueIntent(session, intent, assistantMessageId, {
          clientRequestId: idempotencyKey,
          admission,
          beforeAccept: async (taskSignal) => {
            const signal = AbortSignal.any([c.req.raw.signal, taskSignal]);
            try {
              await turns.waitForStopToSettle(session.id);
            } catch {
              // Fall through so the queue's own stop check rejects with 409.
            }
            if (admission.cancelled || taskSignal.aborted) throw new SessionBusyError(session.id);
            try {
              await approveProjectAction(
                ctx.approvalGate!,
                session.id,
                root,
                "opencode_command",
                { name: commandName, text: parsed.data.text ?? "", workspace: root },
                signal,
                "opencode",
              );
            } catch (err) {
              if (admission.cancelled || taskSignal.aborted) {
                throw new SessionBusyError(session.id);
              }
              throw new OpenCodeApprovalError(err);
            }
            if (admission.cancelled || taskSignal.aborted) throw new SessionBusyError(session.id);
          },
        });
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return c.json({ error: err.message, code: "IDEMPOTENCY_CONFLICT" }, 409);
        }
        if (err instanceof SessionBusyError) {
          return c.json(
            { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
            409,
          );
        }
        if (err instanceof OpenCodeApprovalError) {
          return c.json({ error: err.message || "Command declined" }, 403);
        }
        throw err;
      }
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

      let root: string;
      try {
        root = projectRoot(config, session);
      } catch {
        return c.json({ error: "Workspace path is outside allowed workspace roots" }, 403);
      }
      if (!ctx.approvalGate) {
        return c.json({ error: "Approval gate unavailable" }, 403);
      }

      if (!parsed.data.resume) {
        if (admission.cancelled) {
          return c.json(
            { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
            409,
          );
        }
        try {
          const { opencodeSessionId } = await withApprovedProjectWrite(
            {
              gate: ctx.approvalGate,
              sessionId: session.id,
              root,
              toolName: "opencode_skill",
              args: { id: parsed.data.id, resume: false, workspace: root },
              signal: c.req.raw.signal,
              engine: "opencode",
            },
            () => opencodeEngine.activateSkill(session, parsed.data),
          );
          return c.json({
            activated: true as const,
            skillId: parsed.data.id,
            sessionId: session.id,
            opencodeSessionId,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (
            err instanceof DOMException ||
            /declined|aborted|invalid project workspace/i.test(message)
          ) {
            return c.json({ error: message || "Skill activation declined" }, 403);
          }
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
      const intent = openCodeSkillResumeTurnIntent(parsed.data, root);
      const idempotencyKey = c.req.header("Idempotency-Key")?.trim() || undefined;

      let enqueued: Awaited<ReturnType<typeof turns.enqueueIntent>>;
      try {
        enqueued = await turns.enqueueIntent(session, intent, assistantMessageId, {
          clientRequestId: idempotencyKey,
          admission,
          beforeAccept: async (taskSignal) => {
            const signal = AbortSignal.any([c.req.raw.signal, taskSignal]);
            try {
              await turns.waitForStopToSettle(session.id);
            } catch {
              // Fall through so the queue's own stop check rejects with 409.
            }
            if (admission.cancelled || taskSignal.aborted) throw new SessionBusyError(session.id);
            try {
              await approveProjectAction(
                ctx.approvalGate!,
                session.id,
                root,
                "opencode_skill",
                { id: parsed.data.id, resume: true, workspace: root },
                signal,
                "opencode",
              );
            } catch (err) {
              if (admission.cancelled || taskSignal.aborted) {
                throw new SessionBusyError(session.id);
              }
              throw new OpenCodeApprovalError(err);
            }
            if (admission.cancelled || taskSignal.aborted) throw new SessionBusyError(session.id);
          },
        });
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return c.json({ error: err.message, code: "IDEMPOTENCY_CONFLICT" }, 409);
        }
        if (err instanceof SessionBusyError) {
          return c.json(
            { error: "Session is being stopped; retry shortly.", code: "SESSION_BUSY" },
            409,
          );
        }
        if (err instanceof OpenCodeApprovalError) {
          return c.json({ error: err.message || "Skill declined" }, 403);
        }
        throw err;
      }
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
