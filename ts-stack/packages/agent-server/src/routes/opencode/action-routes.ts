import { SessionCommandRequestSchema, SessionSkillRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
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
              ...(commandInput.attachments?.length
                ? { attachments: commandInput.attachments }
                : {}),
            },
          });
        },
        runTurn: (currentSession, msgId, signal) =>
          withProjectWrite(projectRoot(config, currentSession), signal, () =>
            opencodeEngine.handleCommand(currentSession, commandInput, msgId, signal),
          ),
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
            opencodeEngine.handleSkillResume(currentSession, skillInput, msgId, signal),
          ),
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
