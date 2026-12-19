import { describe, expect, test } from "bun:test";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import { Hono } from "hono";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { QuestionGate } from "../src/forms/question-gate.ts";
import { planTranscriptTruncationSync } from "../src/opencode/session/sync.ts";
import { registerCoreRoutes } from "../src/routes/core-routes.ts";

function buildApp(options?: {
  mode?: "chat" | "code";
  memoryError?: Error;
  openCodeError?: string;
  enabled?: boolean;
}) {
  const session: Session = {
    id: "sess-1",
    mode: options?.mode ?? "chat",
    title: "Test",
    workspacePath: null,
    mastraThreadId: "sess-1",
    opencodeSessionId: "remote-1",
    modelTier: "local",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
  const messages = [
    { id: "1", role: "user" },
    { id: "2", role: "assistant" },
    { id: "3", role: "user" },
    { id: "4", role: "assistant" },
  ];
  const calls: string[] = [];
  const store = {
    getSession: async () => session,
    countMessages: async (_id: string, role?: string) =>
      role ? messages.filter((message) => message.role === role).length : messages.length,
    listMessages: async (_id: string, limit: number) => messages.slice(-limit),
    truncateMessages: async (_id: string, keepCount: number) => {
      calls.push("matrix-truncate");
      messages.splice(keepCount);
      return 4 - keepCount;
    },
  };
  const memoryEngine = {
    truncateThreadMessages: async (_id: string, keepCount: number) => {
      calls.push("mastra-truncate");
      if (options?.memoryError) throw options.memoryError;
      return 4 - keepCount;
    },
  };
  const removedSources: string[][] = [];
  const memoryBridge = {
    removeBridgedOpenCodeMemories: async (
      _sessionId: string,
      removedMessages: Array<{ id: string; metadata?: Record<string, unknown> }>,
    ) => {
      const sourceIds = removedMessages
        .filter((message) => message.metadata?.engine === "opencode")
        .map((message) => message.id);
      if (sourceIds.length === 0) return 0;
      calls.push("bridge-prune");
      removedSources.push(sourceIds);
      return sourceIds.length;
    },
  };
  const opencodeEngine = {
    revertRemoteToUserTurnCount: async () => {
      calls.push("opencode-revert");
      return options?.openCodeError
        ? { reverted: false, error: options.openCodeError }
        : { reverted: true };
    },
  };
  const turns = {
    runExclusive: async (_id: string, fn: () => Promise<unknown>) => ({
      aborted: false,
      value: await fn(),
    }),
  };
  const app = new Hono();
  registerCoreRoutes(app, "/api/mastra/matrix", {
    config: loadCoreConfig({
      OMNI_WORKSPACE_ROOTS: process.cwd(),
      OPENCODE_DEFAULT_WORKSPACE: process.cwd(),
      OPENCODE_ENABLED: String(options?.enabled ?? true),
    }),
    store,
    memoryEngine,
    memoryBridge,
    opencodeEngine,
    questionGate: new QuestionGate(new SSEEventBus()),
    turns,
    discardPartialOnStop: new Set<string>(),
  } as never);
  return { app, calls, messages, removedSources };
}

describe("session truncate synchronization", () => {
  test("ordinary Code turns do not rewind an earlier OpenCode session", async () => {
    const { app, calls, messages } = buildApp({ mode: "code" });
    for (const message of messages.slice(-2))
      Object.assign(message, { metadata: { engine: "mastra" } });
    const response = await app.request("/api/mastra/matrix/sessions/sess-1/truncate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteCount: 2 }),
    });
    expect(response.status).toBe(200);
    expect(calls).toEqual(["mastra-truncate", "matrix-truncate"]);
  });

  test("keeps Matrix transcript intact when Mastra memory truncation fails", async () => {
    const { app, calls, messages } = buildApp({ memoryError: new Error("db unavailable") });
    const response = await app.request("/api/mastra/matrix/sessions/sess-1/truncate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteCount: 2 }),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      code: "TRANSCRIPT_SYNC_FAILED",
      engine: "mastra",
    });
    expect(calls).toEqual(["mastra-truncate"]);
    expect(messages).toHaveLength(4);
  });

  test("keeps Matrix transcript intact when OpenCode revert fails", async () => {
    const { app, calls, messages } = buildApp({
      mode: "code",
      openCodeError: "remote unavailable",
    });
    const response = await app.request("/api/mastra/matrix/sessions/sess-1/truncate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteCount: 2 }),
    });

    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({
      code: "TRANSCRIPT_SYNC_FAILED",
      engine: "opencode",
    });
    expect(calls).toEqual(["opencode-revert"]);
    expect(messages).toHaveLength(4);
  });

  test("truncates Matrix transcript after engine history synchronization succeeds", async () => {
    const { app, calls, messages } = buildApp({ mode: "code" });
    const response = await app.request("/api/mastra/matrix/sessions/sess-1/truncate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteCount: 2 }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ deletedCount: 2, remainingCount: 2 });
    expect(calls).toEqual(["opencode-revert", "matrix-truncate"]);
    expect(messages).toHaveLength(2);
  });

  test("prunes bridging memories for removed native OpenCode sources even without Mastra turns", async () => {
    const { app, calls, messages, removedSources } = buildApp({ mode: "code" });
    for (const message of messages.slice(-2))
      Object.assign(message, { metadata: { engine: "opencode" } });
    const response = await app.request("/api/mastra/matrix/sessions/sess-1/truncate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteCount: 2 }),
    });

    expect(response.status).toBe(200);
    expect(calls).toEqual(["opencode-revert", "bridge-prune", "matrix-truncate"]);
    expect(removedSources).toEqual([["3", "4"]]);
    expect(messages).toHaveLength(2);
  });

  test("disabling OpenCode protects persistent history and blocks remote forms only", async () => {
    const { app, calls } = buildApp({ mode: "code", enabled: false });
    const path = "/api/mastra/matrix/sessions/sess-1";
    expect(await (await app.request(`${path}/forms`)).json()).toEqual({ forms: [] });
    for (const action of ["reply", "cancel"]) {
      expect(
        (
          await app.request(`${path}/forms/remote/${action}`, {
            method: "POST",
            body: JSON.stringify({ answer: { q0: "x" } }),
          })
        ).status,
      ).toBe(503);
    }
    const result = await app.request(`${path}/truncate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deleteCount: 2 }),
    });
    expect(result.status).toBe(502);
    expect(calls).toEqual([]);
  });

  test("pre-dispatch failures exclude both halves of a rejected request", () => {
    const plan = planTranscriptTruncationSync({
      sessionMode: "code",
      keepCount: 2,
      history: [
        { role: "user", metadata: { engine: "mastra", turnId: "offline" } },
        {
          role: "assistant",
          metadata: { engine: "mastra", turnId: "offline", memoryExcluded: true },
        },
        { role: "user", metadata: { engine: "mastra", turnId: "next" } },
      ],
    });
    expect(plan.mastraKeepCount).toBe(0);
    expect(plan.shouldSyncMastra).toBe(true);
  });

  test("image requests and partial image replies do not consume thread positions", () => {
    const history = ["chat", "image", "chat"].flatMap((turnMode, index) =>
      ["user", "assistant"].map((role) => ({
        role,
        mode: "chat" as const,
        metadata: {
          engine: "mastra",
          turnId: String(index),
          ...(role === "user" ? { turnMode } : {}),
        },
      })),
    );
    const plan = (length: number, keepCount: number) =>
      planTranscriptTruncationSync({
        history: history.slice(0, length),
        keepCount,
        sessionMode: "chat",
        opencodeSessionId: "ses_1",
      });
    expect(plan(6, 4)).toEqual({
      shouldSyncMastra: true,
      mastraKeepCount: 2,
      shouldRevertOpenCode: false,
      openCodeKeepUserTurns: 0,
    });
    expect(plan(4, 2).shouldSyncMastra).toBe(false);
    expect(plan(4, 3).shouldSyncMastra).toBe(false);
  });

  test("planTranscriptTruncationSync isolates ephemeral task delegations from persistent OpenCode reverts", () => {
    const plan = planTranscriptTruncationSync({
      sessionMode: "code",
      opencodeSessionId: "ses_remote_1",
      keepCount: 2,
      history: [
        { role: "user", mode: "code", metadata: { opencodeCommand: { name: "review" } } },
        { role: "assistant", mode: "code", metadata: { engine: "opencode" } },
        { role: "user", mode: "code", metadata: { engine: "mastra" } },
        {
          role: "assistant",
          mode: "code",
          metadata: { engine: "mastra", delegatedTo: "opencode", delegationScope: "task" },
        },
      ],
    });
    expect(plan).toEqual({
      shouldSyncMastra: true,
      mastraKeepCount: 0,
      shouldRevertOpenCode: false,
      openCodeKeepUserTurns: 1,
    });
  });
});
