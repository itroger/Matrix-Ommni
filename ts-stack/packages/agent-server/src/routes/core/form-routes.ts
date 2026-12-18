import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { CancelFormRequestSchema, FormReplyRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";
import type { OpenCodeV2Engine } from "../../opencode/execution/engine.ts";

export interface FormRoutesDeps {
  store: MatrixPostgresStore;
  opencodeEngine: OpenCodeV2Engine;
}

/** OpenCode question/permission form endpoints. */
export function registerFormRoutes(app: Hono, basePath: string, deps: FormRoutesDeps): void {
  const { store, opencodeEngine } = deps;

  app.get(`${basePath}/sessions/:id/forms`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const forms = await opencodeEngine.listForms(session);
    return c.json({ forms });
  });

  app.post(`${basePath}/sessions/:id/forms/:formId/reply`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const parsed = FormReplyRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid answer", details: parsed.error.flatten() }, 400);
    }
    await opencodeEngine.replyForm(session, c.req.param("formId"), parsed.data.answer);
    return c.json({ replied: true });
  });

  app.post(`${basePath}/sessions/:id/forms/:formId/cancel`, async (c) => {
    const session = await store.getSession(c.req.param("id"));
    if (!session) return c.json({ error: "Session not found" }, 404);
    const parsed = CancelFormRequestSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) {
      return c.json({ error: "Invalid request", details: parsed.error.flatten() }, 400);
    }
    await opencodeEngine.cancelForm(session, c.req.param("formId"), parsed.data.message);
    return c.json({ cancelled: true });
  });
}
