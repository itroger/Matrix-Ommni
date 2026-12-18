import { describe, expect, test } from "bun:test";
import type { Message, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import {
  messageTurnIntent,
  openCodeCommandTurnIntent,
  openCodeSkillResumeTurnIntent,
  parseTurnIntent,
  type TurnIntent,
} from "../src/turns/intent.ts";
import {
  type DurableTurnState,
  SessionTurnQueue,
  type TurnQueueDeps,
} from "../src/turns/turn-queue.ts";
import { recoverTurnIntent } from "../src/turns/turn-queue-durable.ts";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSession(id: string): Session {
  const now = new Date().toISOString();
  return {
    id,
    mode: "chat",
    title: `Session ${id}`,
    workspacePath: null,
    mastraThreadId: id,
    opencodeSessionId: null,
    modelTier: "local",
    createdAt: now,
    updatedAt: now,
  };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

function createDurableHarness() {
  const sessions = new Map<string, Session>([
    ["sess-1", makeSession("sess-1")],
    ["sess-2", makeSession("sess-2")],
  ]);
  const dbMessages: Message[] = [];
  const executed: string[] = [];
  const gates = new Map<string, Deferred<void>>();
  let idSeq = 0;

  const makeDeps = (): TurnQueueDeps => ({
    getSession: async (sessionId) => sessions.get(sessionId) ?? null,
    appendUserMessage: async () => {
      throw new Error("appendUserMessage should not be called for durably persisted turns");
    },
    persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
      idSeq += 1;
      const msg: Message = {
        id: `msg-${idSeq}`,
        sessionId: session.id,
        role: "user",
        mode: "chat",
        platform: input.platform ?? "web",
        content: input.content,
        metadata: {
          engine: "mastra",
          turnId,
          turnState: "queued" as DurableTurnState,
          ...(options?.enqueuedAt ? { enqueuedAt: options.enqueuedAt } : {}),
          ...(clientRequestId ? { clientRequestId } : {}),
          ...(input.modelTier ? { modelTier: input.modelTier } : {}),
          turnIntent: input,
        },
        createdAt: new Date(Date.now() + idSeq).toISOString(),
      };
      dbMessages.push(msg);
      return { id: msg.id };
    },
    markTurnState: async (messageId, state, extra) => {
      const msg = dbMessages.find((m) => m.id === messageId);
      if (msg) {
        msg.metadata = { ...(msg.metadata ?? {}), turnState: state, ...(extra ?? {}) };
      }
    },
    dropQueuedMessages: async (sessionId, ids) => {
      const idSet = new Set(ids);
      for (let i = dbMessages.length - 1; i >= 0; i -= 1) {
        const m = dbMessages[i]!;
        if (m.sessionId === sessionId && idSet.has(m.id)) {
          dbMessages.splice(i, 1);
        }
      }
    },
    findByClientRequestId: async (sessionId, clientRequestId) => {
      const found = dbMessages.find(
        (m) =>
          m.sessionId === sessionId &&
          m.role === "user" &&
          m.metadata?.clientRequestId === clientRequestId,
      );
      if (!found) return null;
      return {
        turnId: String(found.metadata?.turnId ?? found.id),
        messageId: found.id,
        intent: found.metadata?.turnIntent as TurnIntent | undefined,
      };
    },
    listPendingTurnMessages: async () =>
      dbMessages.filter(
        (m) =>
          m.role === "user" &&
          (m.metadata?.turnState === "queued" || m.metadata?.turnState === "running"),
      ),
    recordInterruptedTurn: async (sessionId, userMessage, turnId, info) => {
      const exists = dbMessages.some(
        (m) => m.sessionId === sessionId && m.role === "assistant" && m.metadata?.turnId === turnId,
      );
      if (exists) return;
      idSeq += 1;
      const engine = userMessage.metadata?.engine === "opencode" ? "opencode" : "mastra";
      dbMessages.push({
        id: `msg-${idSeq}`,
        sessionId,
        role: "assistant",
        mode: userMessage.mode,
        content: "",
        metadata: {
          engine,
          ...(engine === "opencode" ? { executionScope: "persistent" } : {}),
          turnId,
          interrupted: true,
          ...(info
            ? {
                interruptedReason: info.reason,
                interruptedAt: info.interruptedAt,
                sideEffectsPossible: info.sideEffectsPossible,
                autoResumeBlocked: info.autoResumeBlocked,
              }
            : {}),
          recoverable: true,
          error: { type: "server_restart", message: "Interrupted by server restart" },
        },
        createdAt: new Date().toISOString(),
      });
    },
    runTurn: async (session, input, _assistantMessageId, signal) => {
      executed.push(`${session.id}:${input.content}`);
      const gate = deferred();
      gates.set(`${session.id}:${input.content}`, gate);
      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        void gate.promise.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
      if (signal.aborted) throw new Error("aborted");
    },
    onTurnError: () => {},
    onSessionIdle: () => {},
  });

  return { sessions, dbMessages, executed, gates, makeDeps };
}

describe("SessionTurnQueue durable persistence, idempotency, and crash recovery", () => {
  test("persists queued messages before enqueueDurable resolves and transitions states", async () => {
    const h = createDurableHarness();
    const queue = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;

    const r1 = await queue.enqueueDurable(s1, { content: "first", platform: "web" }, "turn-1");
    expect(r1).toEqual({ accepted: true, messageId: "turn-1" });
    // Second prompt queues behind active turn and MUST already be persisted in DB
    const r2 = await queue.enqueueDurable(s1, { content: "second", platform: "web" }, "turn-2");
    expect(r2).toEqual({ accepted: true, messageId: "turn-2" });

    expect(h.dbMessages.length).toBe(2);
    expect(h.dbMessages[1]!.metadata?.turnState).toBe("queued");

    await tick();
    expect(h.dbMessages[0]!.metadata?.turnState).toBe("running");
    expect(h.dbMessages[1]!.metadata?.turnState).toBe("queued");

    h.gates.get("sess-1:first")?.resolve();
    await tick();
    expect(h.dbMessages[0]!.metadata?.turnState).toBe("completed");
    expect(h.dbMessages[1]!.metadata?.turnState).toBe("running");

    h.gates.get("sess-1:second")?.resolve();
    await tick();
    expect(h.dbMessages[1]!.metadata?.turnState).toBe("completed");
  });

  test("preserves arrival FIFO order when concurrent persistence calls finish out of order", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGates = new Map<string, Deferred<void>>();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId) => {
        const gate = deferred();
        persistGates.set(input.content, gate);
        await gate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId);
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    const first = queue.enqueueDurable(s1, { content: "first", platform: "web" }, "turn-1");
    const second = queue.enqueueDurable(s1, { content: "second", platform: "web" }, "turn-2");
    await tick();

    // The second persistence finishes while the first is still blocked.
    persistGates.get("second")?.resolve();
    await expect(second).resolves.toEqual({ accepted: true, messageId: "turn-2" });
    await tick();
    expect(h.executed).toEqual([]);

    // Releasing the first persistence must start "first" before "second".
    persistGates.get("first")?.resolve();
    await expect(first).resolves.toEqual({ accepted: true, messageId: "turn-1" });
    await tick();
    expect(h.executed).toEqual(["sess-1:first"]);

    h.gates.get("sess-1:first")?.resolve();
    await tick();
    expect(h.executed).toEqual(["sess-1:first", "sess-1:second"]);
    h.gates.get("sess-1:second")?.resolve();
    await tick();
  });

  test("restores arrival FIFO order after restart even when concurrent persistence finished out of order", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGates = new Map<string, Deferred<void>>();
    const neverLoadSession = deferred<Session | null>();
    const queueBeforeCrash = new SessionTurnQueue({
      ...baseDeps,
      getSession: () => neverLoadSession.promise,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        const gate = deferred();
        persistGates.set(input.content, gate);
        await gate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    const first = queueBeforeCrash.enqueueDurable(
      s1,
      { content: "first", platform: "web" },
      "turn-1",
    );
    const second = queueBeforeCrash.enqueueDurable(
      s1,
      { content: "second", platform: "web" },
      "turn-2",
    );
    await tick();

    // "second" inserts first; "first" inserts later. Both remain queued because
    // the process crashes before either engine turn starts.
    persistGates.get("second")?.resolve();
    await expect(second).resolves.toEqual({ accepted: true, messageId: "turn-2" });
    persistGates.get("first")?.resolve();
    await expect(first).resolves.toEqual({ accepted: true, messageId: "turn-1" });
    await tick();
    expect(h.dbMessages.map((m) => m.content)).toEqual(["second", "first"]);
    expect(h.dbMessages.every((m) => m.metadata?.turnState === "queued")).toBe(true);
    expect(h.executed).toEqual([]);

    h.executed.length = 0;
    const queueAfterRestart = new SessionTurnQueue(h.makeDeps());
    const summary = await queueAfterRestart.recoverPendingTurns();
    expect(summary).toEqual({ recoveredQueued: 2, markedInterrupted: 0 });
    await tick();

    expect(h.executed).toEqual(["sess-1:first"]);
    h.gates.get("sess-1:first")?.resolve();
    await tick();
    expect(h.executed).toEqual(["sess-1:first", "sess-1:second"]);
    h.gates.get("sess-1:second")?.resolve();
    await tick();
  });

  test("skips a durably queued turn whose persistence fails and still runs the next one", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId) => {
        if (input.content === "broken") throw new Error("insert failed");
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId);
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    const broken = queue.enqueueDurable(s1, { content: "broken", platform: "web" }, "turn-b");
    const next = queue.enqueueDurable(s1, { content: "ok", platform: "web" }, "turn-n");
    await expect(broken).rejects.toThrow("insert failed");
    await expect(next).resolves.toEqual({ accepted: true, messageId: "turn-n" });
    await tick();

    expect(h.executed).toEqual(["sess-1:ok"]);
    h.gates.get("sess-1:ok")?.resolve();
    await tick();
  });

  test("failed queued persistence leaves no ghost snapshot or queued event", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const events: string[] = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "ghost") throw new Error("insert failed");
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
      onTurnQueued: (sessionId, info) => {
        events.push(`queued:${sessionId}:${info.messageId}:${info.position}`);
      },
      onTurnStarted: (sessionId, info) => {
        events.push(`started:${sessionId}:${info.messageId}:${info.remaining}`);
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "turn-a");
    await tick();
    await expect(
      queue.enqueueDurable(s1, { content: "ghost", platform: "web" }, "turn-g"),
    ).rejects.toThrow("insert failed");

    // The failed row was never inserted and its reserved queue slot was removed.
    expect(h.dbMessages.some((m) => m.content === "ghost")).toBe(false);
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);
    expect(queue.pendingCount("sess-1")).toBe(1);
    expect(events).toEqual([]);

    // A later follow-up queues and executes normally with no ghost ahead of it.
    await expect(
      queue.enqueueDurable(s1, { content: "next", platform: "web" }, "turn-n"),
    ).resolves.toEqual({ accepted: true, messageId: "turn-n" });
    expect(events).toEqual(["queued:sess-1:turn-n:1"]);
    h.gates.get("sess-1:active")?.resolve();
    await tick();
    expect(h.executed).toEqual(["sess-1:active", "sess-1:next"]);
    expect(events).toContain("started:sess-1:turn-n:0");
    h.gates.get("sess-1:next")?.resolve();
    await tick();
  });

  test("broadcasts queued SSE events in arrival order even when inserts finish out of order", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGates = new Map<string, Deferred<void>>();
    const events: string[] = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content !== "active") {
          const gate = deferred();
          persistGates.set(input.content, gate);
          await gate.promise;
        }
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
      onTurnQueued: (_sessionId, info) => {
        events.push(`${info.content}:${info.position}`);
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const first = queue.enqueueDurable(s1, { content: "first", platform: "web" }, "t-1");
    const second = queue.enqueueDurable(s1, { content: "second", platform: "web" }, "t-2");
    await tick();

    persistGates.get("second")?.resolve();
    await expect(second).resolves.toEqual({ accepted: true, messageId: "t-2" });
    await tick();
    expect(events).toEqual([]);

    persistGates.get("first")?.resolve();
    await expect(first).resolves.toEqual({ accepted: true, messageId: "t-1" });
    await tick();
    expect(events).toEqual(["first:1", "second:2"]);

    h.gates.get("sess-1:active")?.resolve();
    await tick();
    h.gates.get("sess-1:first")?.resolve();
    await tick();
    h.gates.get("sess-1:second")?.resolve();
    await tick();
  });

  test("hides messages still being prepared from queued snapshots", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const gate = deferred<void>();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "preparing") await gate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const preparing = queue.enqueueDurable(s1, { content: "preparing", platform: "web" }, "t-p");
    await tick();

    expect(queue.queuedSnapshot("sess-1")).toEqual([]);
    gate.resolve();
    await expect(preparing).resolves.toEqual({ accepted: true, messageId: "t-p" });
    expect(queue.queuedSnapshot("sess-1").map((t) => t.content)).toEqual(["preparing"]);

    h.gates.get("sess-1:active")?.resolve();
    await tick();
    h.gates.get("sess-1:preparing")?.resolve();
    await tick();
  });

  test("deduplicates concurrent idempotent retries that wait on the recovery barrier", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const pendingGate = deferred<Message[]>();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      listPendingTurnMessages: () => pendingGate.promise,
    });
    const s1 = h.sessions.get("sess-1")!;
    const recovery = queue.recoverPendingTurns();

    const req: SendMessageRequest = {
      content: "recover retry",
      platform: "web",
      clientRequestId: "req-recovery-1",
    };
    const first = queue.enqueueDurable(s1, req, "t-1");
    const second = queue.enqueueDurable(s1, req, "t-2");
    pendingGate.resolve([]);
    await recovery;

    const [a, b] = await Promise.all([first, second]);
    expect(a.accepted).toBe(true);
    expect(b.accepted).toBe(true);
    expect(b.deduplicated).toBe(true);
    expect(b.messageId).toBe(a.messageId);
    const rows = h.dbMessages.filter((m) => m.metadata?.clientRequestId === "req-recovery-1");
    expect(rows).toHaveLength(1);

    await tick();
    expect(h.executed).toEqual(["sess-1:recover retry"]);
    h.gates.get("sess-1:recover retry")?.resolve();
    await tick();
  });

  test("a stop issued during recovery cancels pending queued rows instead of restoring them", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const pendingGate = deferred<Message[]>();
    h.dbMessages.push({
      id: "msg-pending-1",
      sessionId: "sess-1",
      role: "user",
      mode: "chat",
      platform: "web",
      content: "must-not-recover",
      metadata: { engine: "mastra", turnId: "t-pending-1", turnState: "queued" },
      createdAt: new Date().toISOString(),
    });
    const queue = new SessionTurnQueue({
      ...baseDeps,
      listPendingTurnMessages: () => pendingGate.promise,
    });

    const recovery = queue.recoverPendingTurns();
    const abortPromise = queue.abort("sess-1");
    pendingGate.resolve(h.dbMessages.filter((m) => m.metadata?.turnState === "queued"));
    await expect(abortPromise).resolves.toBe(true);
    const summary = await recovery;

    expect(summary).toEqual({ recoveredQueued: 0, markedInterrupted: 0 });
    await tick();
    expect(h.executed).toEqual([]);
    expect(h.dbMessages.some((m) => m.content === "must-not-recover")).toBe(false);
  });

  test("stop surfaces cancellation persistence failure and falls back to marking rows cancelled", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const markStates: Array<{ id: string; state: DurableTurnState }> = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      dropQueuedMessages: async () => {
        throw new Error("delete failed");
      },
      markTurnState: async (messageId, state, extra) => {
        markStates.push({ id: messageId, state });
        await baseDeps.markTurnState!(messageId, state, extra);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    await queue.enqueueDurable(s1, { content: "queued", platform: "web" }, "t-q");
    const queuedRow = h.dbMessages.find((m) => m.content === "queued")!;

    await expect(queue.abort("sess-1")).resolves.toBe(true);
    expect(markStates.some((m) => m.id === queuedRow.id && m.state === "cancelled")).toBe(true);
    expect(queuedRow.metadata?.turnState).toBe("cancelled");
  });

  test("stop rejects when both dropping and marking cancelled fail", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      dropQueuedMessages: async () => {
        throw new Error("delete failed");
      },
      markTurnState: async (messageId, state, extra) => {
        if (state === "cancelled" && messageId === "msg-2") {
          throw new Error("mark cancel failed");
        }
        await baseDeps.markTurnState!(messageId, state, extra);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    await queue.enqueueDurable(s1, { content: "queued", platform: "web" }, "t-q");

    await expect(queue.abort("sess-1")).rejects.toThrow("delete failed");
  });

  test("stop waits for in-flight queued persistence and deletes the newly inserted row", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "slow-persist") await persistGate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const pendingQueued = queue.enqueueDurable(
      s1,
      { content: "slow-persist", platform: "web" },
      "t-slow",
    );
    await tick();

    let abortResolved = false;
    const abortPromise = queue.abort("sess-1").then((result) => {
      abortResolved = true;
      return result;
    });
    await tick();
    expect(abortResolved).toBe(false);

    persistGate.resolve();
    await expect(abortPromise).resolves.toBe(true);
    await expect(pendingQueued).resolves.toEqual({
      accepted: false,
      messageId: "t-slow",
    });
    expect(h.dbMessages.some((m) => m.content === "slow-persist")).toBe(false);

    // A fresh server instance must not recover the stopped prompt.
    const restarted = new SessionTurnQueue(h.makeDeps());
    await expect(restarted.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 0,
      markedInterrupted: 0,
    });
  });

  test("effective queued count stays aligned between snapshots and SSE events", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const events: string[] = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "preparing") await persistGate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
      onTurnQueued: (_sessionId, info) => {
        events.push(`queued:${info.content}:${info.position}`);
      },
      onTurnStarted: (_sessionId, info) => {
        events.push(`started:${info.messageId}:${info.remaining}`);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const preparing = queue.enqueueDurable(s1, { content: "preparing", platform: "web" }, "t-p");
    const ready = queue.enqueueDurable(s1, { content: "ready", platform: "web" }, "t-r");
    await expect(ready).resolves.toEqual({ accepted: true, messageId: "t-r" });
    // The later ready turn is persisted, but broadcasts wait for the earlier
    // preparing turn to settle; snapshot reflects the effective ready queue.
    expect(queue.queuedSnapshot("sess-1").map((t) => t.content)).toEqual(["ready"]);
    expect(queue.pendingCount("sess-1")).toBe(2);
    expect(events).toEqual([]);

    persistGate.resolve();
    await expect(preparing).resolves.toEqual({ accepted: true, messageId: "t-p" });
    await tick();
    expect(queue.queuedSnapshot("sess-1").map((t) => t.content)).toEqual(["preparing", "ready"]);
    expect(events).toEqual(["queued:preparing:1", "queued:ready:2"]);

    h.gates.get("sess-1:active")?.resolve();
    await tick();
    expect(events).toContain("started:t-p:1");
    h.gates.get("sess-1:preparing")?.resolve();
    await tick();
    expect(events).toContain("started:t-r:0");
    h.gates.get("sess-1:ready")?.resolve();
    await tick();
  });

  test("async persistence cancellation failure is surfaced to the stop request", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "slow-persist") await persistGate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
      dropQueuedMessages: async () => {
        throw new Error("delete failed");
      },
      markTurnState: async (messageId, state, extra) => {
        if (state === "cancelled" && messageId === "msg-2") {
          throw new Error("mark cancel failed");
        }
        await baseDeps.markTurnState!(messageId, state, extra);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const pendingQueued = queue.enqueueDurable(
      s1,
      { content: "slow-persist", platform: "web" },
      "t-slow",
    );
    await tick();
    const abortOutcome = queue.abort("sess-1").then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const pendingOutcome = pendingQueued.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await tick();
    persistGate.resolve();
    const aborted = await abortOutcome;
    const pending = await pendingOutcome;
    expect(aborted.ok).toBe(false);
    expect(pending.ok).toBe(false);
    if (!aborted.ok) expect(String(aborted.error)).toContain("delete failed");
    if (!pending.ok) expect(String(pending.error)).toContain("delete failed");
  });

  test("recovery cancellation failure makes the stop request fail instead of reporting success", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const pendingGate = deferred<Message[]>();
    h.dbMessages.push({
      id: "msg-pending-1",
      sessionId: "sess-1",
      role: "user",
      mode: "chat",
      platform: "web",
      content: "must-not-recover",
      metadata: { engine: "mastra", turnId: "t-pending-1", turnState: "queued" },
      createdAt: new Date().toISOString(),
    });
    const queue = new SessionTurnQueue({
      ...baseDeps,
      listPendingTurnMessages: () => pendingGate.promise,
      dropQueuedMessages: async () => {
        throw new Error("delete failed");
      },
      markTurnState: async (messageId, state, extra) => {
        if (messageId === "msg-pending-1" && state === "cancelled") {
          throw new Error("mark cancel failed");
        }
        await baseDeps.markTurnState!(messageId, state, extra);
      },
    });
    const recovery = queue.recoverPendingTurns();
    const abortOutcome = queue.abort("sess-1").then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    pendingGate.resolve(h.dbMessages.filter((m) => m.metadata?.turnState === "queued"));
    const aborted = await abortOutcome;
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(String(aborted.error)).toContain("delete failed");
    await expect(recovery).resolves.toEqual({ recoveredQueued: 0, markedInterrupted: 0 });
  });

  test("conditional abort only cancels the targeted task and leaves newer tasks running", async () => {
    const h = createDurableHarness();
    const queue = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "old", platform: "web" }, "m-old");
    await tick();
    await queue.enqueueDurable(s1, { content: "new", platform: "web" }, "m-new");

    await expect(queue.abort("sess-1", { messageId: "m-old" })).resolves.toBe(true);
    await tick();
    expect(h.executed).toEqual(["sess-1:old", "sess-1:new"]);
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);

    // A stale conditional stop for the old id cannot cancel the new active turn.
    await expect(queue.abort("sess-1", { messageId: "m-old" })).resolves.toBe(false);
    h.gates.get("sess-1:new")?.resolve();
    await tick();
  });

  test("custom tasks share effective queue positions and ordered queued events", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const events: string[] = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "durable") await persistGate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
      onTurnQueued: (_sessionId, info) => {
        events.push(`${info.content}:${info.position}`);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const durable = queue.enqueueDurable(s1, { content: "durable", platform: "web" }, "t-d");
    const skillIntent = openCodeSkillResumeTurnIntent({
      id: "skill-1",
      resume: true,
      platform: "web",
    });
    const custom = queue.enqueueIntent(s1, skillIntent, "t-c");
    await expect(custom).resolves.toEqual({ accepted: true, messageId: "t-c" });
    expect(queue.queuedSnapshot("sess-1").map((t) => t.content)).toEqual([skillIntent.content]);
    expect(events).toEqual([]);

    persistGate.resolve();
    await expect(durable).resolves.toEqual({ accepted: true, messageId: "t-d" });
    await tick();
    expect(queue.queuedSnapshot("sess-1").map((t) => t.content)).toEqual([
      "durable",
      skillIntent.content,
    ]);
    expect(events).toEqual(["durable:1", "[skill] skill-1:2"]);

    await queue.abort("sess-1");
  });

  test("active first message cancellation failure propagates to unconditional and conditional stops", async () => {
    for (const conditional of [false, true]) {
      const h = createDurableHarness();
      const baseDeps = h.makeDeps();
      const persistGate = deferred<void>();
      const queue = new SessionTurnQueue({
        ...baseDeps,
        persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
          await persistGate.promise;
          return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
        },
        dropQueuedMessages: async () => {
          throw new Error("drop failed");
        },
        markTurnState: async (messageId, state, extra) => {
          if (state === "cancelled") throw new Error("mark failed");
          await baseDeps.markTurnState!(messageId, state, extra);
        },
      });
      const s1 = h.sessions.get("sess-1")!;
      const firstOutcome = queue
        .enqueueDurable(s1, { content: "first", platform: "web" }, "t-first")
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await tick();
      const abortOutcome = (
        conditional ? queue.abort("sess-1", { messageId: "t-first" }) : queue.abort("sess-1")
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      persistGate.resolve();
      const [aborted, first] = await Promise.all([abortOutcome, firstOutcome]);
      expect(aborted.ok).toBe(false);
      expect(first.ok).toBe(false);
      if (!aborted.ok) expect(String(aborted.error)).toContain("drop failed");
      if (!first.ok) expect(String(first.error)).toContain("drop failed");
    }
  });

  test("conditional queue cancellation event targets the cancelled message and reports remaining depth", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const cleared: string[] = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      onQueueCleared: (_sessionId, droppedCount, info) => {
        cleared.push(`${droppedCount}:${info?.messageId ?? ""}:${info?.remaining ?? -1}`);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    await queue.enqueueDurable(s1, { content: "keep-1", platform: "web" }, "t-b");
    await queue.enqueueDurable(s1, { content: "cancel", platform: "web" }, "t-c");
    await queue.enqueueDurable(s1, { content: "keep-2", platform: "web" }, "t-d");

    await expect(queue.abort("sess-1", { messageId: "t-c" })).resolves.toBe(true);
    expect(cleared).toEqual(["1:t-c:2"]);
    expect(queue.queuedSnapshot("sess-1").map((t) => t.messageId)).toEqual(["t-b", "t-d"]);

    await queue.abort("sess-1");
    h.gates.get("sess-1:active")?.resolve();
    await tick();
  });

  test("conditional cancellation clears event ordering behind pending queued broadcasts", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const events: string[] = [];
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
        if (input.content === "durable") await persistGate.promise;
        return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
      },
      onTurnQueued: (_sessionId, info) => {
        events.push(`queued:${info.content}:${info.position}`);
      },
      onQueueCleared: (_sessionId, droppedCount, info) => {
        events.push(`cleared:${droppedCount}:${info?.messageId}:${info?.remaining}`);
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const durable = queue.enqueueDurable(s1, { content: "durable", platform: "web" }, "t-d");
    await expect(
      queue.enqueueIntent(
        s1,
        openCodeCommandTurnIntent({ name: "review", text: "", platform: "web" }),
        "t-c",
      ),
    ).resolves.toEqual({ accepted: true, messageId: "t-c" });
    await tick();
    expect(events).toEqual([]);

    await expect(queue.abort("sess-1", { messageId: "t-c" })).resolves.toBe(true);
    persistGate.resolve();
    await expect(durable).resolves.toEqual({ accepted: true, messageId: "t-d" });
    await tick();
    expect(events).toEqual(["queued:durable:1", "cleared:1:t-c:1"]);

    await queue.abort("sess-1");
  });

  test("deduplicates when persistence hits a database unique constraint race", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    let lookupCount = 0;
    const queue = new SessionTurnQueue({
      ...baseDeps,
      findByClientRequestId: async (sessionId, clientRequestId) => {
        lookupCount += 1;
        if (lookupCount === 1) return null;
        return {
          turnId: "t-existing",
          messageId: "msg-existing",
          intent: messageTurnIntent({
            content: "retry",
            platform: "web",
            clientRequestId: "req-race",
          }),
        };
      },
      persistQueuedMessage: async () => {
        const err = new Error("duplicate key value violates unique constraint");
        (err as Error & { code?: string }).code = "23505";
        throw err;
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    const result = await queue.enqueueDurable(
      s1,
      { content: "retry", platform: "web", clientRequestId: "req-race" },
      "t-new",
    );
    expect(result).toEqual({
      accepted: true,
      deduplicated: true,
      messageId: "t-existing",
    });
    expect(h.dbMessages).toEqual([]);
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);
    await tick();
    expect(h.executed).toEqual([]);
  });

  test("deduplicates sequential and concurrent retries with the same clientRequestId", async () => {
    const h = createDurableHarness();
    const queue = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;

    const req: SendMessageRequest = {
      content: "idempotent hello",
      platform: "ios",
      clientRequestId: "req-abc-123",
    };

    // Fire two concurrent identical requests
    const [a, b] = await Promise.all([
      queue.enqueueDurable(s1, req, "turn-a"),
      queue.enqueueDurable(s1, req, "turn-b"),
    ]);

    expect(a.accepted).toBe(true);
    expect(b.accepted).toBe(true);
    expect(b.deduplicated).toBe(true);
    expect(b.messageId).toBe(a.messageId);
    expect(h.dbMessages.length).toBe(1);

    // Sequential retry after DB write completes
    const c = await queue.enqueueDurable(s1, req, "turn-c");
    expect(c).toEqual({
      accepted: true,
      deduplicated: true,
      messageId: a.messageId,
    });
    expect(h.dbMessages.length).toBe(1);
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);

    await tick();
    expect(h.executed).toEqual(["sess-1:idempotent hello"]);
    h.gates.get("sess-1:idempotent hello")?.resolve();
  });

  test("recovers queued turns in FIFO order after server restart and marks running turns interrupted without re-running them", async () => {
    const h = createDurableHarness();
    const queueBeforeCrash = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;
    const s2 = h.sessions.get("sess-2")!;

    // Turn 1 starts running on sess-1; Turn 2 & Turn 3 stay queued behind it.
    // Turn 4 is queued on sess-2 (simulated crash before it started).
    await queueBeforeCrash.enqueueDurable(
      s1,
      { content: "side-effect-turn", platform: "web" },
      "t-1",
    );
    await tick();
    await queueBeforeCrash.enqueueDurable(s1, { content: "queued-1", platform: "web" }, "t-2");
    await queueBeforeCrash.enqueueDurable(s1, { content: "queued-2", platform: "web" }, "t-3");

    // Directly insert a queued message for sess-2 to simulate another session's queued turn
    h.dbMessages.push({
      id: "msg-s2-q1",
      sessionId: s2.id,
      role: "user",
      mode: "chat",
      platform: "cli",
      content: "other-session-queued",
      metadata: { engine: "mastra", turnId: "t-s2-1", turnState: "queued" },
      createdAt: new Date(Date.now() + 1000).toISOString(),
    });

    // Simulate server restart: brand new SessionTurnQueue instance, empty in-memory state
    h.executed.length = 0;
    const queueAfterRestart = new SessionTurnQueue(h.makeDeps());
    const summary = await queueAfterRestart.recoverPendingTurns();

    expect(summary).toEqual({ recoveredQueued: 3, markedInterrupted: 1 });

    // Running turn MUST be marked interrupted with an assistant recovery record, NEVER re-run
    const t1User = h.dbMessages.find((m) => m.metadata?.turnId === "t-1" && m.role === "user");
    const t1Assistant = h.dbMessages.find(
      (m) => m.metadata?.turnId === "t-1" && m.role === "assistant",
    );
    expect(t1User?.metadata?.turnState).toBe("interrupted");
    expect(t1Assistant?.metadata?.interrupted).toBe(true);
    expect(t1Assistant?.metadata?.recoverable).toBe(true);

    await tick();
    // Side-effectful running turn was NOT re-executed; queued-1 on sess-1 and
    // other-session-queued on sess-2 both start concurrently!
    expect(h.executed).not.toContain("sess-1:side-effect-turn");
    expect(h.executed).toContain("sess-1:queued-1");
    expect(h.executed).toContain("sess-2:other-session-queued");
    expect(h.executed).not.toContain("sess-1:queued-2");

    // Completing queued-1 starts queued-2 in FIFO order
    h.gates.get("sess-1:queued-1")?.resolve();
    await tick();
    expect(h.executed).toContain("sess-1:queued-2");

    h.gates.get("sess-1:queued-2")?.resolve();
    h.gates.get("sess-2:other-session-queued")?.resolve();
    await tick();
  });

  test("session query failure between persistence and running propagates to stop instead of reporting success", async () => {
    for (const conditional of [false, true]) {
      const h = createDurableHarness();
      const baseDeps = h.makeDeps();
      const queryGate = deferred<Session | null>();
      const queue = new SessionTurnQueue({
        ...baseDeps,
        getSession: () => queryGate.promise,
      });
      const s1 = h.sessions.get("sess-1")!;
      await expect(
        queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a"),
      ).resolves.toEqual({ accepted: true, messageId: "t-a" });
      await tick();

      const abortOutcome = (
        conditional ? queue.abort("sess-1", { messageId: "t-a" }) : queue.abort("sess-1")
      ).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await tick();
      queryGate.reject(new Error("session query failed"));

      const aborted = await abortOutcome;
      expect(aborted.ok).toBe(false);
      if (!aborted.ok) expect(String(aborted.error)).toContain("session query failed");
      expect(h.dbMessages[0]!.metadata?.turnState).toBe("cancelled");
      expect(h.executed).toEqual([]);
    }
  });

  test("stop timing out while the pre-running session query is pending fails instead of reporting success", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const neverQuery = deferred<Session | null>();
    const queue = new SessionTurnQueue(
      {
        ...baseDeps,
        getSession: () => neverQuery.promise,
      },
      { abortGraceMs: 30, stopSettlePollMs: 5 },
    );
    const s1 = h.sessions.get("sess-1")!;
    await expect(
      queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a"),
    ).resolves.toEqual({ accepted: true, messageId: "t-a" });
    await tick();

    await expect(queue.abort("sess-1")).rejects.toThrow("Stop timed out before turn t-a started");
    expect(h.executed).toEqual([]);
    expect(queue.isStopping("sess-1")).toBe(false);
  });

  test("abort deletes persisted unstarted queued messages so they do not resurrect on restart", async () => {
    const h = createDurableHarness();
    const queue = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;

    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    await queue.enqueueDurable(s1, { content: "drop-me", platform: "web" }, "t-b");
    expect(h.dbMessages.length).toBe(2);

    await queue.abort("sess-1");
    await tick();

    // Queued message was removed from DB; active message was marked cancelled
    expect(h.dbMessages.some((m) => m.content === "drop-me")).toBe(false);
    const activeMsg = h.dbMessages.find((m) => m.content === "active");
    expect(activeMsg?.metadata?.turnState).toBe("cancelled");
  });

  test("stop times out instead of hanging when active persistence never settles", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const neverPersist = deferred<{ id: string }>();
    const queue = new SessionTurnQueue(
      {
        ...baseDeps,
        persistQueuedMessage: () => neverPersist.promise,
      },
      { abortGraceMs: 30, stopSettlePollMs: 5 },
    );
    const s1 = h.sessions.get("sess-1")!;
    const pending = queue.enqueueDurable(s1, { content: "blocked", platform: "web" }, "t-a");
    await tick();

    await expect(queue.abort("sess-1")).rejects.toThrow("Stop timed out before turn t-a started");
    expect(queue.isStopping("sess-1")).toBe(false);
    // Keep the original enqueue request from surfacing as an unhandled rejection.
    void pending.catch(() => {});
  });

  test("stop times out instead of hanging when queued persistence never settles", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const queue = new SessionTurnQueue(
      {
        ...baseDeps,
        persistQueuedMessage: async (session, input, turnId, clientRequestId, options) => {
          if (input.content === "blocked") await persistGate.promise;
          return baseDeps.persistQueuedMessage!(session, input, turnId, clientRequestId, options);
        },
      },
      { abortGraceMs: 30, stopSettlePollMs: 5 },
    );
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    const pending = queue.enqueueDurable(s1, { content: "blocked", platform: "web" }, "t-b");
    await tick();

    await expect(queue.abort("sess-1")).rejects.toThrow(
      "Stop timed out waiting for queued turn persistence",
    );
    expect(queue.isStopping("sess-1")).toBe(false);
    void pending.catch(() => {});
  });

  test("stop times out instead of hanging when queued cancellation DB write never settles", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const neverDrop = deferred<void>();
    const queue = new SessionTurnQueue(
      {
        ...baseDeps,
        dropQueuedMessages: () => neverDrop.promise,
      },
      { abortGraceMs: 30, stopSettlePollMs: 5 },
    );
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();
    await queue.enqueueDurable(s1, { content: "queued", platform: "web" }, "t-b");

    await expect(queue.abort("sess-1")).rejects.toThrow("Stop timed out cancelling queued turns");
    expect(queue.isStopping("sess-1")).toBe(false);
  });

  test("stop times out instead of hanging when session idle DB cleanup never settles", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const neverIdle = deferred<void>();
    const queue = new SessionTurnQueue(
      {
        ...baseDeps,
        onSessionIdle: () => neverIdle.promise,
      },
      { abortGraceMs: 30, stopSettlePollMs: 5 },
    );
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();

    await expect(queue.abort("sess-1")).rejects.toThrow(
      "Stop timed out during session idle cleanup",
    );
    expect(queue.isStopping("sess-1")).toBe(false);
  });

  test("multi-stage stop waits share one deadline instead of resetting the full budget", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const neverIdle = deferred<void>();
    const queue = new SessionTurnQueue(
      {
        ...baseDeps,
        runTurn: async (_session, _input, _assistantMessageId, signal) => {
          await new Promise<void>((resolve) => {
            const settleAfterAbort = () => setTimeout(resolve, 100);
            if (signal.aborted) settleAfterAbort();
            else signal.addEventListener("abort", settleAfterAbort, { once: true });
          });
          throw new Error("aborted");
        },
        onSessionIdle: () => neverIdle.promise,
      },
      { abortGraceMs: 200, stopSettlePollMs: 5 },
    );
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-a");
    await tick();

    const startedAt = Date.now();
    await expect(queue.abort("sess-1")).rejects.toThrow(
      "Stop timed out during session idle cleanup",
    );
    const elapsedMs = Date.now() - startedAt;
    // Old behavior granted the idle stage another full 200ms grace (~300ms total).
    expect(elapsedMs).toBeLessThan(255);
    expect(queue.isStopping("sess-1")).toBe(false);
  });

  test("OpenCode command and skill intents wait for durable persistence before acceptance", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const persistGate = deferred<void>();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async (session, intent, turnId, clientRequestId, options) => {
        await persistGate.promise;
        const result = await baseDeps.persistQueuedMessage!(
          session,
          intent,
          turnId,
          clientRequestId,
          options,
        );
        const row = h.dbMessages.find((msg) => msg.id === result.id);
        if (row) {
          row.metadata = {
            ...(row.metadata ?? {}),
            engine: intent.kind === "message" ? "mastra" : "opencode",
            turnIntent: intent,
          };
        }
        return result;
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    const commandIntent = openCodeCommandTurnIntent({
      name: "/review",
      text: "src/app.ts",
      platform: "web",
    });
    let accepted = false;
    const pending = queue.enqueueIntent(s1, commandIntent, "t-command").then((result) => {
      accepted = result.accepted;
      return result;
    });
    await tick();
    expect(accepted).toBe(false);
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);
    expect(h.dbMessages).toEqual([]);

    persistGate.resolve();
    await expect(pending).resolves.toEqual({ accepted: true, messageId: "t-command" });
    expect(h.dbMessages).toHaveLength(1);
    expect(h.dbMessages[0]!.content).toBe("/review src/app.ts");
    expect(h.dbMessages[0]!.metadata?.turnIntent).toEqual(commandIntent);
    await tick();
    expect(h.executed).toContain("sess-1:/review src/app.ts");
    h.gates.get("sess-1:/review src/app.ts")?.resolve();
    await tick();

    const skillIntent = openCodeSkillResumeTurnIntent({
      id: "tdd",
      resume: true,
      platform: "web",
    });
    await expect(queue.enqueueIntent(s1, skillIntent, "t-skill")).resolves.toEqual({
      accepted: true,
      messageId: "t-skill",
    });
    await tick();
    expect(h.executed).toContain("sess-1:[skill] tdd");
    h.gates.get("sess-1:[skill] tdd")?.resolve();
    await tick();
  });

  test("durable intent acceptance rejects when persistence fails and leaves no queued task", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      persistQueuedMessage: async () => {
        throw new Error("database unavailable");
      },
    });
    const s1 = h.sessions.get("sess-1")!;
    await expect(
      queue.enqueueIntent(
        s1,
        openCodeSkillResumeTurnIntent({ id: "tdd", resume: true, platform: "web" }),
        "t-fail",
      ),
    ).rejects.toThrow("database unavailable");
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);
    await tick();
    expect(h.executed).toEqual([]);
  });

  test("crash recovery restores serialized OpenCode command and skill intents in FIFO order", async () => {
    const h = createDurableHarness();
    const commandIntent = openCodeCommandTurnIntent({
      name: "review",
      text: "src/app.ts",
      platform: "web",
    });
    const skillIntent = openCodeSkillResumeTurnIntent({
      id: "tdd",
      resume: true,
      platform: "web",
    });
    const now = Date.now();
    h.dbMessages.push(
      {
        id: "msg-command",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: commandIntent.content,
        metadata: {
          engine: "opencode",
          turnId: "t-command",
          turnState: "queued",
          enqueuedAt: new Date(now).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(commandIntent)),
        },
        createdAt: new Date(now).toISOString(),
      },
      {
        id: "msg-skill",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: skillIntent.content,
        metadata: {
          engine: "opencode",
          turnId: "t-skill",
          turnState: "queued",
          enqueuedAt: new Date(now + 1).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(skillIntent)),
        },
        createdAt: new Date(now + 1).toISOString(),
      },
    );
    const queue = new SessionTurnQueue(h.makeDeps());
    await expect(queue.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 2,
      markedInterrupted: 0,
    });
    await tick();
    expect(h.executed).toEqual(["sess-1:/review src/app.ts"]);
    h.gates.get("sess-1:/review src/app.ts")?.resolve();
    await tick();
    expect(h.executed).toEqual(["sess-1:/review src/app.ts", "sess-1:[skill] tdd"]);
    h.gates.get("sess-1:[skill] tdd")?.resolve();
    await tick();
  });

  test("restart interrupts a running OpenCode command with file changes and recovers queued skill without replaying", async () => {
    const h = createDurableHarness();
    const commandIntent = openCodeCommandTurnIntent({
      name: "review",
      text: "src/app.ts",
      platform: "web",
    });
    const skillIntent = openCodeSkillResumeTurnIntent({
      id: "tdd",
      resume: true,
      platform: "web",
    });
    const now = Date.now();
    h.dbMessages.push(
      {
        id: "msg-running-command",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: commandIntent.content,
        metadata: {
          engine: "opencode",
          executionScope: "persistent",
          turnId: "t-running-command",
          turnState: "running",
          startedAt: new Date(now).toISOString(),
          enqueuedAt: new Date(now).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(commandIntent)),
          fileModifications: ["src/app.ts"],
        },
        createdAt: new Date(now).toISOString(),
      },
      {
        id: "msg-queued-skill",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: skillIntent.content,
        metadata: {
          engine: "opencode",
          executionScope: "persistent",
          turnId: "t-queued-skill",
          turnState: "queued",
          enqueuedAt: new Date(now + 1).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(skillIntent)),
        },
        createdAt: new Date(now + 1).toISOString(),
      },
    );

    const restarted = new SessionTurnQueue(h.makeDeps());
    await expect(restarted.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 1,
      markedInterrupted: 1,
    });

    const runningUser = h.dbMessages.find(
      (m) => m.metadata?.turnId === "t-running-command" && m.role === "user",
    );
    const runningAssistant = h.dbMessages.find(
      (m) => m.metadata?.turnId === "t-running-command" && m.role === "assistant",
    );
    expect(runningUser?.metadata).toMatchObject({
      turnState: "interrupted",
      interruptedReason: "server_restart",
      sideEffectsPossible: true,
      autoResumeBlocked: true,
    });
    expect(runningAssistant?.metadata).toMatchObject({
      engine: "opencode",
      executionScope: "persistent",
      interrupted: true,
      sideEffectsPossible: true,
      autoResumeBlocked: true,
      recoverable: true,
    });
    expect(runningAssistant?.metadata?.interruptedAt).toBeTruthy();

    await tick();
    expect(h.executed).toEqual(["sess-1:[skill] tdd"]);
    h.gates.get("sess-1:[skill] tdd")?.resolve();
    await tick();
  });

  test("queued row with side-effect evidence is interrupted instead of blindly replayed", async () => {
    const h = createDurableHarness();
    const codingIntent = messageTurnIntent({
      content: "edit src/app.ts",
      platform: "web",
      turnMode: "code",
    });
    h.dbMessages.push({
      id: "msg-queued-side-effect",
      sessionId: "sess-1",
      role: "user",
      mode: "code",
      platform: "web",
      content: "edit src/app.ts",
      metadata: {
        engine: "mastra",
        turnMode: "code",
        turnId: "t-side-effect",
        turnState: "queued",
        diffs: [{ path: "src/app.ts" }],
        turnIntent: JSON.parse(JSON.stringify(codingIntent)),
      },
      createdAt: new Date().toISOString(),
    });
    const restarted = new SessionTurnQueue(h.makeDeps());
    await expect(restarted.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 0,
      markedInterrupted: 1,
    });
    await tick();
    expect(h.executed).toEqual([]);
    expect(h.dbMessages[0]!.metadata?.turnState).toBe("interrupted");
  });

  test("repeated OpenCode command submission deduplicates across server restart", async () => {
    const h = createDurableHarness();
    const firstQueue = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;
    const commandIntent = openCodeCommandTurnIntent({
      name: "review",
      text: "src/app.ts",
      platform: "web",
    });
    await expect(
      firstQueue.enqueueIntent(s1, commandIntent, "t-command", {
        clientRequestId: "command-request-1",
      }),
    ).resolves.toEqual({ accepted: true, messageId: "t-command" });
    await tick();

    // New process instance with the same persisted request id must dedupe
    // against PostgreSQL instead of enqueueing a second command.
    const restartedQueue = new SessionTurnQueue(h.makeDeps());
    await expect(
      restartedQueue.enqueueIntent(s1, commandIntent, "t-command-retry", {
        clientRequestId: "command-request-1",
      }),
    ).resolves.toEqual({
      accepted: true,
      deduplicated: true,
      messageId: "t-command",
    });
    expect(h.dbMessages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(h.executed).toEqual(["sess-1:/review src/app.ts"]);
    h.gates.get("sess-1:/review src/app.ts")?.resolve();
    await tick();
  });

  test("cancelling queued OpenCode skill prevents resurrection after restart", async () => {
    const h = createDurableHarness();
    const queue = new SessionTurnQueue(h.makeDeps());
    const s1 = h.sessions.get("sess-1")!;
    await queue.enqueueIntent(
      s1,
      openCodeCommandTurnIntent({ name: "review", text: "", platform: "web" }),
      "t-command",
    );
    await tick();
    await queue.enqueueIntent(
      s1,
      openCodeSkillResumeTurnIntent({ id: "tdd", resume: true, platform: "web" }),
      "t-skill",
    );
    await queue.abort("sess-1");
    await tick();

    expect(h.dbMessages.some((m) => m.metadata?.turnId === "t-skill")).toBe(false);
    expect(h.executed).not.toContain("sess-1:[skill] tdd");

    const restarted = new SessionTurnQueue(h.makeDeps());
    await expect(restarted.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 0,
      markedInterrupted: 0,
    });
    await tick();
    expect(h.executed).not.toContain("sess-1:[skill] tdd");
  });

  test("TurnIntent round-trips through JSON and rejects malformed persisted values", () => {
    const commandIntent = openCodeCommandTurnIntent({
      name: "/review",
      text: "src/app.ts",
      platform: "web",
    });
    expect(parseTurnIntent(JSON.parse(JSON.stringify(commandIntent)))).toEqual(commandIntent);
    const messageIntent = messageTurnIntent({ content: "hello", platform: "cli" });
    expect(parseTurnIntent(JSON.parse(JSON.stringify(messageIntent)))).toEqual(messageIntent);
    expect(parseTurnIntent({ kind: "opencode.command", content: "/x", command: {} })).toBeNull();
    expect(parseTurnIntent({ kind: "unknown", content: "x" })).toBeNull();
  });

  test("queued OpenCode command and skill resume are rejected when the workspace changes before execution", async () => {
    const h = createDurableHarness();
    const s1 = h.sessions.get("sess-1")!;
    s1.workspacePath = "/ws/a";
    const errors: string[] = [];
    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      validateTurnIntent: (session, intent) => {
        if (intent.kind === "message") return;
        if (!intent.approvedWorkspaceRoot) {
          throw new Error(
            "OpenCode task is missing its approved workspace root; re-approval is required.",
          );
        }
        if (session.workspacePath !== intent.approvedWorkspaceRoot) {
          throw new Error(
            "Session workspace changed after approval; re-approval is required before execution.",
          );
        }
      },
      onTurnError: (_sessionId, err) => {
        errors.push(err instanceof Error ? err.message : String(err));
      },
    });

    await queue.enqueueDurable(s1, { content: "active", platform: "web" }, "t-active");
    await tick();
    await queue.enqueueIntent(
      s1,
      openCodeCommandTurnIntent({ name: "review", text: "src/app.ts", platform: "web" }, "/ws/a"),
      "t-command",
    );
    await queue.enqueueIntent(
      s1,
      openCodeSkillResumeTurnIntent({ id: "tdd", resume: true, platform: "web" }, "/ws/a"),
      "t-skill",
    );

    // The user switches the session workspace while both OpenCode tasks are queued.
    s1.workspacePath = "/ws/b";
    h.gates.get("sess-1:active")?.resolve();
    for (let i = 0; i < 20 && queue.hasPendingTurns("sess-1"); i += 1) await tick();

    expect(h.executed).toEqual(["sess-1:active"]);
    expect(errors).toHaveLength(2);
    expect(errors.every((message) => /workspace changed after approval/i.test(message))).toBe(true);
    for (const turnId of ["t-command", "t-skill"]) {
      const row = h.dbMessages.find(
        (msg) => msg.role === "user" && msg.metadata?.turnId === turnId,
      );
      expect(row?.metadata).toMatchObject({ turnState: "failed", autoResumeBlocked: true });
      expect(String(row?.metadata?.rejectionReason)).toMatch(/re-approval is required/i);
    }
  });

  test("restart recovery re-enqueues queued OpenCode tasks only when the approved workspace still matches", async () => {
    const h = createDurableHarness();
    h.sessions.get("sess-1")!.workspacePath = "/ws/a";
    const commandIntent = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    const skillIntent = openCodeSkillResumeTurnIntent(
      { id: "tdd", resume: true, platform: "web" },
      "/ws/a",
    );
    const now = Date.now();
    h.dbMessages.push(
      {
        id: "msg-command",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: commandIntent.content,
        metadata: {
          engine: "opencode",
          turnId: "t-command",
          turnState: "queued",
          enqueuedAt: new Date(now).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(commandIntent)),
        },
        createdAt: new Date(now).toISOString(),
      },
      {
        id: "msg-skill",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: skillIntent.content,
        metadata: {
          engine: "opencode",
          turnId: "t-skill",
          turnState: "queued",
          enqueuedAt: new Date(now + 1).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(skillIntent)),
        },
        createdAt: new Date(now + 1).toISOString(),
      },
    );
    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      validateTurnIntent: (session, intent) => {
        if (intent.kind === "message") return;
        if (
          !intent.approvedWorkspaceRoot ||
          session.workspacePath !== intent.approvedWorkspaceRoot
        ) {
          throw new Error("approved workspace mismatch; re-approval is required");
        }
      },
    });
    await expect(queue.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 2,
      markedInterrupted: 0,
    });
    await tick();
    expect(h.executed).toEqual(["sess-1:/review src/app.ts"]);
    h.gates.get("sess-1:/review src/app.ts")?.resolve();
    await tick();
    expect(h.executed).toEqual(["sess-1:/review src/app.ts", "sess-1:[skill] tdd"]);
    h.gates.get("sess-1:[skill] tdd")?.resolve();
    await tick();
  });

  test("restart recovery rejects queued OpenCode tasks whose workspace changed", async () => {
    const h = createDurableHarness();
    h.sessions.get("sess-1")!.workspacePath = "/ws/new";
    const commandIntent = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/old",
    );
    const skillIntent = openCodeSkillResumeTurnIntent(
      { id: "tdd", resume: true, platform: "web" },
      "/ws/old",
    );
    const now = Date.now();
    h.dbMessages.push(
      {
        id: "msg-command-changed",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: commandIntent.content,
        metadata: {
          engine: "opencode",
          turnId: "t-command-changed",
          turnState: "queued",
          enqueuedAt: new Date(now).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(commandIntent)),
        },
        createdAt: new Date(now).toISOString(),
      },
      {
        id: "msg-skill-changed",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: skillIntent.content,
        metadata: {
          engine: "opencode",
          turnId: "t-skill-changed",
          turnState: "queued",
          enqueuedAt: new Date(now + 1).toISOString(),
          turnIntent: JSON.parse(JSON.stringify(skillIntent)),
        },
        createdAt: new Date(now + 1).toISOString(),
      },
    );
    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      validateTurnIntent: (session, intent) => {
        if (intent.kind === "message") return;
        if (session.workspacePath !== intent.approvedWorkspaceRoot) {
          throw new Error(
            "Session workspace changed after approval; re-approval is required before execution.",
          );
        }
      },
    });
    await expect(queue.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 0,
      markedInterrupted: 2,
    });
    await tick();
    expect(h.executed).toEqual([]);
    for (const turnId of ["t-command-changed", "t-skill-changed"]) {
      const row = h.dbMessages.find(
        (msg) => msg.role === "user" && msg.metadata?.turnId === turnId,
      );
      expect(row?.metadata).toMatchObject({ turnState: "failed", autoResumeBlocked: true });
      expect(String(row?.metadata?.rejectionReason)).toMatch(/re-approval is required/i);
    }
  });

  test("historical queued OpenCode rows without an approved workspace recover as intents but are rejected without re-approval", async () => {
    const h = createDurableHarness();
    h.sessions.get("sess-1")!.workspacePath = "/ws/current";
    const now = Date.now();
    h.dbMessages.push(
      {
        id: "msg-legacy-command",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: "/review src/app.ts",
        metadata: {
          engine: "opencode",
          turnId: "t-legacy-command",
          turnState: "queued",
          opencodeCommand: { name: "review", text: "src/app.ts" },
        },
        createdAt: new Date(now).toISOString(),
      },
      {
        id: "msg-legacy-skill",
        sessionId: "sess-1",
        role: "user",
        mode: "code",
        platform: "web",
        content: "[skill] tdd",
        metadata: {
          engine: "opencode",
          turnId: "t-legacy-skill",
          turnState: "queued",
          opencodeSkill: { id: "tdd" },
        },
        createdAt: new Date(now + 1).toISOString(),
      },
    );

    const recoveredCommand = recoverTurnIntent(h.dbMessages[0]!);
    expect(recoveredCommand.kind).toBe("opencode.command");
    expect(recoveredCommand.approvedWorkspaceRoot).toBeUndefined();
    const recoveredSkill = recoverTurnIntent(h.dbMessages[1]!);
    expect(recoveredSkill.kind).toBe("opencode.skill");
    expect(recoveredSkill.approvedWorkspaceRoot).toBeUndefined();

    const baseDeps = h.makeDeps();
    const queue = new SessionTurnQueue({
      ...baseDeps,
      validateTurnIntent: (session, intent) => {
        if (intent.kind === "message") return;
        if (!intent.approvedWorkspaceRoot) {
          throw new Error(
            "OpenCode task is missing its approved workspace root; re-approval is required.",
          );
        }
        if (session.workspacePath !== intent.approvedWorkspaceRoot) {
          throw new Error("approved workspace mismatch");
        }
      },
    });
    await expect(queue.recoverPendingTurns()).resolves.toEqual({
      recoveredQueued: 0,
      markedInterrupted: 2,
    });
    await tick();
    expect(h.executed).toEqual([]);
    for (const turnId of ["t-legacy-command", "t-legacy-skill"]) {
      const row = h.dbMessages.find(
        (msg) => msg.role === "user" && msg.metadata?.turnId === turnId,
      );
      expect(row?.metadata).toMatchObject({ turnState: "failed", autoResumeBlocked: true });
      expect(String(row?.metadata?.rejectionReason)).toMatch(
        /missing its approved workspace root/i,
      );
    }
  });

  test("runs beforeAccept once for concurrent identical retries and skips it for accepted duplicates", async () => {
    const h = createDurableHarness();
    const s1 = h.sessions.get("sess-1")!;
    let approvals = 0;
    const approvalGate = deferred<void>();
    const queue = new SessionTurnQueue(h.makeDeps());
    const intent = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );

    const first = queue.enqueueIntent(s1, intent, "t-first", {
      clientRequestId: "same-key",
      beforeAccept: async () => {
        approvals += 1;
        await approvalGate.promise;
      },
    });
    await tick();
    const second = queue.enqueueIntent(s1, intent, "t-second", {
      clientRequestId: "same-key",
      beforeAccept: () => {
        approvals += 1;
      },
    });
    await tick();
    expect(approvals).toBe(1);

    approvalGate.resolve();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult).toEqual({ accepted: true, messageId: "t-first" });
    expect(secondResult).toEqual({
      accepted: true,
      deduplicated: true,
      messageId: "t-first",
    });
    expect(approvals).toBe(1);

    const third = await queue.enqueueIntent(s1, intent, "t-third", {
      clientRequestId: "same-key",
      beforeAccept: () => {
        approvals += 1;
      },
    });
    expect(third).toEqual({
      accepted: true,
      deduplicated: true,
      messageId: "t-first",
    });
    expect(approvals).toBe(1);
    expect(h.dbMessages.filter((m) => m.metadata?.clientRequestId === "same-key")).toHaveLength(1);

    await tick();
    h.gates.get("sess-1:/review src/app.ts")?.resolve();
    await tick();
  });

  test("beforeAccept receives the task signal and stopping ends the wait immediately", async () => {
    const h = createDurableHarness();
    const s1 = h.sessions.get("sess-1")!;
    const queue = new SessionTurnQueue(h.makeDeps(), { abortGraceMs: 1_000 });
    const intent = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    let taskSignal: AbortSignal | undefined;

    const pending = queue.enqueueIntent(s1, intent, "t-approval", {
      beforeAccept: (signal) => {
        taskSignal = signal;
        return new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });
    await tick();
    expect(taskSignal).toBeDefined();
    expect(taskSignal!.aborted).toBe(false);

    const startedAt = Date.now();
    await expect(queue.abort("sess-1")).resolves.toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(500);
    await expect(pending).resolves.toEqual({ accepted: false, messageId: "t-approval" });
    expect(h.dbMessages).toHaveLength(0);
    expect(h.executed).toEqual([]);
  });

  test("removing a queued turn cancels its beforeAccept wait", async () => {
    const h = createDurableHarness();
    const s1 = h.sessions.get("sess-1")!;
    const queue = new SessionTurnQueue(h.makeDeps());
    await expect(
      queue.enqueueDurable(s1, { content: "first", platform: "web" }, "t-first"),
    ).resolves.toEqual({ accepted: true, messageId: "t-first" });
    await tick();
    expect(h.executed).toEqual(["sess-1:first"]);

    const intent = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    let queuedSignal: AbortSignal | undefined;
    const queued = queue.enqueueIntent(s1, intent, "t-queued-approval", {
      beforeAccept: (signal) => {
        queuedSignal = signal;
        return new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    });
    await tick();
    expect(queuedSignal).toBeDefined();
    expect(queuedSignal!.aborted).toBe(false);

    const startedAt = Date.now();
    await expect(queue.cancelTurn("sess-1", "t-queued-approval")).resolves.toBe(true);
    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(queuedSignal!.aborted).toBe(true);
    await expect(queued).resolves.toEqual({
      accepted: false,
      messageId: "t-queued-approval",
    });
    expect(h.dbMessages.filter((m) => m.metadata?.turnId === "t-queued-approval")).toHaveLength(0);

    h.gates.get("sess-1:first")?.resolve();
    await tick();
  });

  test("a late approval after task abort cannot persist or execute", async () => {
    const h = createDurableHarness();
    const s1 = h.sessions.get("sess-1")!;
    const queue = new SessionTurnQueue(h.makeDeps());
    const intent = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    const approval = deferred<void>();
    let taskSignal: AbortSignal | undefined;

    const pending = queue.enqueueIntent(s1, intent, "t-late-approval", {
      beforeAccept: async (signal) => {
        taskSignal = signal;
        await approval.promise;
      },
    });
    await tick();
    expect(taskSignal).toBeDefined();

    const stop = queue.abort("sess-1");
    await tick();
    expect(taskSignal!.aborted).toBe(true);
    // Simulate an approval decision that resolves successfully after the stop.
    approval.resolve();

    await expect(stop).resolves.toBe(true);
    await expect(pending).resolves.toEqual({ accepted: false, messageId: "t-late-approval" });
    expect(h.dbMessages).toHaveLength(0);
    expect(h.executed).toEqual([]);
  });

  test("rejects reusing an Idempotency-Key for different task type or content before approval", async () => {
    const h = createDurableHarness();
    const s1 = h.sessions.get("sess-1")!;
    let approvals = 0;
    const queue = new SessionTurnQueue(h.makeDeps());
    const command = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    const sameCommand = openCodeCommandTurnIntent(
      { name: "review", text: "src/app.ts", platform: "web" },
      "/ws/a",
    );
    const changedCommand = openCodeCommandTurnIntent(
      { name: "review", text: "other.ts", platform: "web" },
      "/ws/a",
    );
    const changedSkill = openCodeSkillResumeTurnIntent(
      { id: "tdd", resume: true, platform: "web" },
      "/ws/a",
    );

    await expect(
      queue.enqueueIntent(s1, command, "t-command", {
        clientRequestId: "key-conflict",
        beforeAccept: () => {
          approvals += 1;
        },
      }),
    ).resolves.toEqual({ accepted: true, messageId: "t-command" });
    await tick();
    expect(approvals).toBe(1);

    await expect(
      queue.enqueueIntent(s1, changedCommand, "t-different-content", {
        clientRequestId: "key-conflict",
        beforeAccept: () => {
          approvals += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "IdempotencyConflictError", reason: "content" });
    await expect(
      queue.enqueueIntent(s1, changedSkill, "t-different-kind", {
        clientRequestId: "key-conflict",
        beforeAccept: () => {
          approvals += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "IdempotencyConflictError", reason: "task_type" });
    expect(approvals).toBe(1);

    // In-flight duplicate with changed content conflicts immediately while the
    // first request is still waiting for approval, without starting approval.
    const inFlightApproval = deferred<void>();
    const pendingFirst = queue.enqueueIntent(s1, sameCommand, "t-inflight", {
      clientRequestId: "key-inflight",
      beforeAccept: async () => {
        approvals += 1;
        await inFlightApproval.promise;
      },
    });
    await tick();
    await expect(
      queue.enqueueIntent(s1, changedCommand, "t-inflight-conflict", {
        clientRequestId: "key-inflight",
        beforeAccept: () => {
          approvals += 1;
        },
      }),
    ).rejects.toMatchObject({ name: "IdempotencyConflictError", reason: "content" });
    expect(approvals).toBe(2);
    inFlightApproval.resolve();
    await expect(pendingFirst).resolves.toEqual({ accepted: true, messageId: "t-inflight" });

    await tick();
    for (const gate of h.gates.values()) gate.resolve();
    await tick();
  });

  test("unique constraint race still validates the existing intent before deduplicating", async () => {
    const h = createDurableHarness();
    const baseDeps = h.makeDeps();
    let lookupCount = 0;
    const queue = new SessionTurnQueue({
      ...baseDeps,
      findByClientRequestId: async () => {
        lookupCount += 1;
        if (lookupCount === 1) return null;
        return {
          turnId: "t-existing",
          messageId: "msg-existing",
          intent: openCodeCommandTurnIntent(
            { name: "review", text: "original.ts", platform: "web" },
            "/ws/a",
          ),
        };
      },
      persistQueuedMessage: async () => {
        const err = new Error("duplicate key value violates unique constraint");
        (err as Error & { code?: string }).code = "23505";
        throw err;
      },
    });
    const s1 = h.sessions.get("sess-1")!;

    await expect(
      queue.enqueueIntent(
        s1,
        openCodeCommandTurnIntent({ name: "review", text: "changed.ts", platform: "web" }, "/ws/a"),
        "t-new",
        { clientRequestId: "req-race-conflict" },
      ),
    ).rejects.toMatchObject({ name: "IdempotencyConflictError", reason: "content" });
  });
});
