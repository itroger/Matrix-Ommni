import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { CancelFormRequestSchema, FormReplyRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import { QUESTION_PREFIX, type QuestionGate } from "../../forms/question-gate.ts";
import type { OpenCodeV2Engine } from "../../opencode/execution/engine.ts";

export interface FormRoutesDeps {
  store: Pick<MatrixPostgresStore, "getSession">;
  opencodeEngine: Pick<OpenCodeV2Engine, "listForms" | "replyForm" | "cancelForm">;
  questionGate: QuestionGate;
  openCodeEnabled: boolean;
}

/** Matrix-native and OpenCode question/permission form endpoints. */
export function registerFormRoutes(app: Hono, basePath: string, deps: FormRoutesDeps): void {
  const { store, opencodeEngine, questionGate } = deps;

  app.get(`${basePath}/sessions/:id/forms`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const localForms = questionGate.listForms(session.id);
    const remoteForms = deps.openCodeEnabled ? await opencodeEngine.listForms(session) : [];
    return c.json({ forms: [...localForms, ...remoteForms] });
  });

  app.post(`${basePath}/sessions/:id/forms/:formId/reply`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const parsed = FormReplyRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid answer", details: parsed.error.flatten() }, 400);
    }
    const id = c.req.param("formId");
    if (id.startsWith(QUESTION_PREFIX)) {
      const result = questionGate.reply(session.id, id, parsed.data.answer);
      if (result === "invalid") return c.json({ error: "Invalid answer" }, 400);
      if (!result) return c.json({ error: "Question not found" }, 404);
    } else {
      if (!deps.openCodeEnabled) return c.json({ error: "OpenCode disabled" }, 503);
      await opencodeEngine.replyForm(session, id, parsed.data.answer);
    }
    return c.json({ replied: true });
  });

  app.post(`${basePath}/sessions/:id/forms/:formId/cancel`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const parsed = CancelFormRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    const id = c.req.param("formId");
    if (id.startsWith(QUESTION_PREFIX)) {
      if (!questionGate.cancel(session.id, id)) return c.json({ error: "Question not found" }, 404);
    } else {
      if (!deps.openCodeEnabled) return c.json({ error: "OpenCode disabled" }, 503);
      await opencodeEngine.cancelForm(session, id, parsed.data.message);
    }
    return c.json({ cancelled: true });
  });
}
