import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import { registerCoreRoutes } from "../src/routes/core-routes.ts";

function buildApp() {
  const session: Session = {
    id: "sess-1",
    mode: "chat",
    title: "Test",
    workspacePath: null,
    mastraThreadId: "sess-1",
    opencodeSessionId: null,
    modelTier: "local",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const calls: Array<string | { messageId: string }> = [];
  const turns = {
    abort: async (_id: string, options?: { messageId?: string } | string) => {
      if (typeof options === "string") calls.push(options);
      else if (options?.messageId) calls.push({ messageId: options.messageId });
      else calls.push("unconditional");
      return true;
    },
  };
  const app = new Hono();
  registerCoreRoutes(app, "/api/mastra/matrix", {
    config: loadCoreConfig({
      OMNI_WORKSPACE_ROOTS: process.cwd(),
      OPENCODE_DEFAULT_WORKSPACE: process.cwd(),
    }),
    store: { getSession: async () => session },
    opencodeEngine: {},
    turns,
    discardPartialOnStop: new Set<string>(),
  } as never);
  return { app, calls };
}

describe("abort conditional target validation", () => {
  test("rejects malformed bodies and invalid or conflicting targets without aborting", async () => {
    const { app, calls } = buildApp();
    const path = "/api/mastra/matrix/sessions/sess-1/abort";
    const badBodies = [
      "{",
      "null",
      "[]",
      JSON.stringify({ messageId: "" }),
      JSON.stringify({ messageId: "   " }),
      JSON.stringify({ messageId: 123 }),
      JSON.stringify({ messageId: null }),
      JSON.stringify({ messageId: "m-1", turnId: "m-2" }),
      JSON.stringify({ messageId: "m-1", unexpected: true }),
    ];
    for (const body of badBodies) {
      const res = await app.request(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      });
      expect(res.status).toBe(400);
    }
    const emptyQuery = await app.request(`${path}?messageId=%20`, { method: "POST" });
    expect(emptyQuery.status).toBe(400);
    const conflict = await app.request(`${path}?messageId=m-query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: "m-body" }),
    });
    expect(conflict.status).toBe(400);
    expect(calls).toEqual([]);
  });

  test("accepts a valid conditional target or an empty unconditional stop", async () => {
    const { app, calls } = buildApp();
    const path = "/api/mastra/matrix/sessions/sess-1/abort";
    const conditional = await app.request(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messageId: " m-1 " }),
    });
    expect(conditional.status).toBe(200);
    expect(await conditional.json()).toEqual({ aborted: true });
    const unconditional = await app.request(path, { method: "POST" });
    expect(unconditional.status).toBe(200);
    expect(calls).toEqual([{ messageId: "m-1" }, "unconditional"]);
  });
});
