import { describe, expect, test } from "bun:test";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";
import {
  SessionBusyError,
  SessionTurnQueue,
  type SessionTurnQueueOptions,
  type TurnQueueDeps,
} from "../src/turns/turn-queue.ts";

interface Deferred<T> {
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

function request(content: string): SendMessageRequest {
  return { content, platform: "web" };
}

function session(id = "sess-1"): Session {
  const now = new Date().toISOString();
  return {
    id,
    mode: "chat",
    title: "Test",
    workspacePath: null,
    mastraThreadId: "mastra-1",
    opencodeSessionId: null,
    modelTier: "local",
    createdAt: now,
    updatedAt: now,
  };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setup(
  options: {
    slowTurns?: Set<string>;
    failingTurns?: Set<string>;
    queueOptions?: SessionTurnQueueOptions;
  } = {},
) {
  const events: string[] = [];
  const gates = new Map<string, Deferred<void>>();
  const slowTurns = options.slowTurns ?? new Set<string>();
  const failingTurns = options.failingTurns ?? new Set<string>();

  const deps: TurnQueueDeps = {
    getSession: async (sessionId) => (sessionId === "sess-1" ? session("sess-1") : null),
    appendUserMessage: async (_session, input) => {
      events.push(`user:${input.content}`);
    },
    persistQueuedMessage: async (_session, _intent, turnId) => ({ id: `persisted-${turnId}` }),
    runTurn: async (_session, input, _assistantMessageId, signal) => {
      events.push(`start:${input.content}`);
      if (failingTurns.has(input.content)) throw new Error("engine exploded");

      const gate = deferred();
      gates.set(input.content, gate);

      if (slowTurns.has(input.content)) {
        // Simulates an engine that does not settle immediately when aborted.
        await gate.promise;
        if (signal.aborted) throw new Error("aborted");
        events.push(`end:${input.content}`);
        return;
      }

      await new Promise<void>((resolve) => {
        const onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        void gate.promise.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });

      if (signal.aborted) throw new Error("aborted");
      events.push(`end:${input.content}`);
    },
    onTurnError: (sessionId, err) => {
      events.push(`error:${sessionId}:${err instanceof Error ? err.message : String(err)}`);
    },
    onSessionIdle: (sessionId, messageId) => {
      events.push(`idle:${sessionId}`);
      events.push(`idleMessage:${sessionId}:${messageId ?? ""}`);
    },
    onTurnQueued: (sessionId, info) => {
      events.push(`queued:${sessionId}:${info.messageId}:${info.content}:${info.position}`);
    },
    onTurnStarted: (sessionId, info) => {
      events.push(`turnStarted:${sessionId}:${info.messageId}:${info.remaining}`);
    },
    onQueueCleared: (sessionId, droppedCount) => {
      events.push(`cleared:${sessionId}:${droppedCount}`);
    },
  };

  return { queue: new SessionTurnQueue(deps, options.queueOptions), events, gates };
}

describe("SessionTurnQueue", () => {
  test("serializes turns per session and preserves FIFO order", async () => {
    const { queue, events, gates } = setup();

    expect(queue.enqueue("sess-1", request("a"), "m-a")).toBe(true);
    expect(queue.enqueue("sess-1", request("b"), "m-b")).toBe(true);
    await tick();

    expect(events).toContain("user:a");
    expect(events).toContain("start:a");
    expect(events).not.toContain("start:b");
    expect(queue.pendingCount("sess-1")).toBe(2);

    gates.get("a")?.resolve();
    await tick();

    expect(events).toContain("end:a");
    expect(events).toContain("start:b");
    expect(queue.pendingCount("sess-1")).toBe(1);

    gates.get("b")?.resolve();
    await tick();

    expect(events).toContain("end:b");
    expect(queue.hasPendingTurns("sess-1")).toBe(false);
  });

  test("abort signals the active turn, drops queued follow-ups, and idles the session", async () => {
    const { queue, events } = setup();
    queue.enqueue("sess-1", request("a"), "m-a");
    queue.enqueue("sess-1", request("b"), "m-b");
    await tick();

    await expect(queue.abort("sess-1")).resolves.toBe(true);

    expect(events).toContain("idle:sess-1");
    expect(events).toContain("idleMessage:sess-1:m-a");
    expect(events).not.toContain("user:b");
    expect(events).not.toContain("start:b");
    expect(queue.hasPendingTurns("sess-1")).toBe(false);
  });

  test("invalid conditional abort target never degrades to stopping the whole session", async () => {
    const { queue, events, gates } = setup();
    queue.enqueue("sess-1", request("a"), "m-a");
    queue.enqueue("sess-1", request("b"), "m-b");
    await tick();

    const invalidTargets: unknown[] = [
      "",
      "   ",
      "\n\t",
      { messageId: "" },
      { messageId: "  " },
      { messageId: 123 },
    ];
    for (const target of invalidTargets) {
      await expect(
        queue.abort("sess-1", target as string | { messageId?: string }),
      ).rejects.toThrow("messageId");
    }
    // Neither the active turn nor the queued follow-up was stopped.
    expect(events).not.toContain("idle:sess-1");
    expect(events).not.toContain("start:b");
    expect(queue.hasPendingTurns("sess-1")).toBe(true);

    await expect(queue.abort("sess-1", { messageId: " m-b " })).resolves.toBe(true);
    expect(events).not.toContain("idle:sess-1");

    await expect(queue.abort("sess-1")).resolves.toBe(true);
    expect(events).toContain("idle:sess-1");
    expect(events).not.toContain("start:b");
    expect(queue.hasPendingTurns("sess-1")).toBe(false);
  });

  test("rejects new messages while stopping and never starts an orphan turn", async () => {
    const { queue, events, gates } = setup({ slowTurns: new Set(["slow"]) });
    queue.enqueue("sess-1", request("slow"), "m-slow");
    await tick();

    const abortPromise = queue.abort("sess-1");
    await tick();

    expect(queue.isStopping("sess-1")).toBe(true);
    expect(queue.enqueue("sess-1", request("late"), "m-late")).toBe(false);

    gates.get("slow")?.resolve();
    await expect(abortPromise).resolves.toBe(true);

    expect(events).not.toContain("start:late");
    expect(queue.hasPendingTurns("sess-1")).toBe(false);

    // The session is usable again after maintenance.
    expect(queue.enqueue("sess-1", request("after"), "m-after")).toBe(true);
    await tick();
    expect(events).toContain("start:after");
    gates.get("after")?.resolve();
  });

  test("runExclusive blocks enqueues until destructive maintenance completes", async () => {
    const { queue, events, gates } = setup({ slowTurns: new Set(["slow"]) });
    queue.enqueue("sess-1", request("slow"), "m-slow");
    await tick();

    let maintenanceStarted = false;
    const maintenanceGate = deferred();
    const maintenance = queue.runExclusive("sess-1", async () => {
      maintenanceStarted = true;
      events.push("truncate");
      await maintenanceGate.promise;
      return 7;
    });
    await tick();

    // The destructive callback only starts after the active turn has settled.
    expect(maintenanceStarted).toBe(false);
    expect(queue.isStopping("sess-1")).toBe(true);
    expect(queue.enqueue("sess-1", request("blocked"), "m-blocked")).toBe(false);

    gates.get("slow")?.resolve();
    await tick();
    expect(maintenanceStarted).toBe(true);
    expect(queue.enqueue("sess-1", request("blocked"), "m-blocked")).toBe(false);

    // Concurrent maintenance now waits for the running one instead of failing
    // with SESSION_BUSY ("stop then immediately regenerate" sequence).
    const concurrent = queue.runExclusive("sess-1", async () => 0);
    maintenanceGate.resolve();
    await expect(maintenance).resolves.toEqual({ aborted: true, value: 7 });
    await expect(concurrent).resolves.toEqual({ aborted: false, value: 0 });
    expect(events).not.toContain("start:blocked");
    expect(queue.isStopping("sess-1")).toBe(false);

    queue.enqueue("sess-1", request("after"), "m-after");
    await tick();
    expect(events).toContain("start:after");
    gates.get("after")?.resolve();
  });

  test("a stop supersedes messages admitted before it, but not messages sent after it", async () => {
    const { queue, events, gates } = setup();

    // Simulate a send request that arrived (and created its admission) before
    // the user pressed stop, while its HTTP handler was awaiting DB lookups.
    const early = queue.beginMessageAdmission("sess-1");
    const abortPromise = queue.abort("sess-1");
    expect(early.cancelled).toBe(true);
    await abortPromise;

    const earlyResult = await queue.enqueueDurable(session(), request("early"), "m-early", {
      admission: early,
    });
    expect(earlyResult.accepted).toBe(false);
    queue.endMessageAdmission(early);

    // A send that arrives while/after the stop waits for it to settle and then
    // runs normally; it must not be canceled by the earlier stop.
    const late = queue.beginMessageAdmission("sess-1");
    expect(late.cancelled).toBe(false);
    await abortPromise;
    const lateResult = await queue.enqueueDurable(session(), request("late"), "m-late", {
      admission: late,
    });
    expect(lateResult.accepted).toBe(true);
    queue.endMessageAdmission(late);
    await tick();

    expect(events).not.toContain("start:early");
    expect(events).toContain("start:late");
    gates.get("late")?.resolve();
  });

  test("runExclusive waits for an in-flight stop and then proceeds", async () => {
    const { queue, events, gates } = setup({ slowTurns: new Set(["slow"]) });
    queue.enqueue("sess-1", request("slow"), "m-slow");
    await tick();

    // User presses "stop" (abort settles slowly), then immediately "regenerate":
    // the truncate must wait for the abort to finish instead of raising 409.
    const abortPromise = queue.abort("sess-1");
    await tick();
    expect(queue.isStopping("sess-1")).toBe(true);

    const truncate = queue.runExclusive("sess-1", async () => {
      events.push("truncate");
      return 3;
    });

    gates.get("slow")?.resolve();
    await expect(abortPromise).resolves.toBe(true);
    // The abort already removed the active turn, so the queued truncate finds
    // nothing left to stop (aborted: false) but still runs to completion.
    await expect(truncate).resolves.toEqual({ aborted: false, value: 3 });
    expect(events).toContain("truncate");
    expect(queue.isStopping("sess-1")).toBe(false);

    // The session accepts new turns again right away.
    expect(queue.enqueue("sess-1", request("after"), "m-after")).toBe(true);
    await tick();
    expect(events).toContain("start:after");
    gates.get("after")?.resolve();
  });

  test("runExclusive still raises SessionBusyError when a stop never settles", async () => {
    const { queue, events, gates } = setup({
      slowTurns: new Set(["slow"]),
      queueOptions: { stopSettleTimeoutMs: 60, stopSettlePollMs: 5 },
    });
    queue.enqueue("sess-1", request("slow"), "m-slow");
    await tick();

    const abortPromise = queue.abort("sess-1");
    await tick();
    expect(queue.isStopping("sess-1")).toBe(true);

    await expect(queue.runExclusive("sess-1", async () => 0)).rejects.toBeInstanceOf(
      SessionBusyError,
    );

    gates.get("slow")?.resolve();
    await expect(abortPromise).resolves.toBe(true);
    expect(events).toContain("idle:sess-1");
  });

  test("abort gives up on a stuck engine, releases the session, and unblocks regenerate", async () => {
    // "stuck" simulates an engine whose completion never settles after abort.
    const { queue, events, gates } = setup({
      slowTurns: new Set(["stuck"]),
      queueOptions: { abortGraceMs: 60, stopSettlePollMs: 5, stopSettleTimeoutMs: 1_000 },
    });
    queue.enqueue("sess-1", request("stuck"), "m-stuck");
    await tick();

    const start = Date.now();
    await expect(queue.abort("sess-1")).resolves.toBe(true);
    expect(Date.now() - start).toBeLessThan(5_000);
    expect(events).toContain("idle:sess-1");
    expect(queue.isStopping("sess-1")).toBe(false);

    // The stale engine completion must not block the next turn (regenerate).
    expect(queue.enqueue("sess-1", request("after"), "m-after")).toBe(true);
    await tick();
    expect(events).toContain("start:after");

    // Nor must it block destructive maintenance (truncate after regenerate).
    // The regenerated "after" turn is active, so the maintenance aborts it.
    await expect(queue.runExclusive("sess-1", async () => 5)).resolves.toEqual({
      aborted: true,
      value: 5,
    });

    gates.get("after")?.resolve();
  });

  test("reports engine failures and continues with the next queued turn", async () => {
    const { queue, events, gates } = setup({ failingTurns: new Set(["boom"]) });
    queue.enqueue("sess-1", request("boom"), "m-boom");
    queue.enqueue("sess-1", request("next"), "m-next");
    await tick();

    expect(events).toContain("error:sess-1:engine exploded");
    expect(events).toContain("start:next");
    gates.get("next")?.resolve();
  });

  test("skips deleted sessions without persisting or running them", async () => {
    const { queue, events } = setup();
    expect(queue.enqueue("missing-session", request("ghost"), "m-ghost")).toBe(true);
    await tick();

    expect(events).not.toContain("user:ghost");
    expect(events).not.toContain("start:ghost");
    expect(queue.hasPendingTurns("missing-session")).toBe(false);
  });

  test("emits turn lifecycle events for prompts queued behind the active turn", async () => {
    const { queue, events, gates } = setup();
    // First turn executes immediately: never reported as queued.
    expect(queue.enqueue("sess-1", request("a"), "m-a")).toBe(true);
    await tick();
    expect(events).not.toContain("queued:sess-1:m-b:b:1");

    // Second prompt queues behind the active turn.
    expect(queue.enqueue("sess-1", request("b"), "m-b")).toBe(true);
    expect(events).toContain("queued:sess-1:m-b:b:1");
    expect(queue.queuedSnapshot("sess-1")).toEqual([
      {
        messageId: "m-b",
        content: "b",
        platform: "web",
        enqueuedAt: expect.any(String),
      },
    ]);

    // Third prompt extends the queue; positions are authoritative.
    expect(queue.enqueue("sess-1", request("c"), "m-c")).toBe(true);
    expect(events).toContain("queued:sess-1:m-c:c:2");
    expect(queue.queuedSnapshot("sess-1").map((t) => t.messageId)).toEqual(["m-b", "m-c"]);

    // The first queued turn starts once the active one finishes; the second
    // stays queued with an updated remaining count.
    gates.get("a")?.resolve();
    await tick();
    expect(events).toContain("turnStarted:sess-1:m-b:1");
    expect(queue.queuedSnapshot("sess-1").map((t) => t.messageId)).toEqual(["m-c"]);

    gates.get("b")?.resolve();
    await tick();
    expect(events).toContain("turnStarted:sess-1:m-c:0");
    gates.get("c")?.resolve();
  });

  test("emits one cleared event with the dropped count when a stop drains the queue", async () => {
    const { queue, events } = setup();
    queue.enqueue("sess-1", request("a"), "m-a");
    queue.enqueue("sess-1", request("b"), "m-b");
    queue.enqueue("sess-1", request("c"), "m-c");
    await tick();

    await expect(queue.abort("sess-1")).resolves.toBe(true);

    expect(events).toContain("cleared:sess-1:2");
    expect(events.filter((e) => e.startsWith("cleared:")).length).toBe(1);
    expect(queue.queuedSnapshot("sess-1")).toEqual([]);
  });

  test("does not emit a cleared event when stopping a session with an empty queue", async () => {
    const { queue, events, gates } = setup();
    queue.enqueue("sess-1", request("solo"), "m-solo");
    await tick();

    await expect(queue.abort("sess-1")).resolves.toBe(true);
    expect(events).not.toContain("cleared:sess-1:1");
    expect(events.filter((e) => e.startsWith("cleared:")).length).toBe(0);
    gates.get("solo")?.resolve();
  });
});
