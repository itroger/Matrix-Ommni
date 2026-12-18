import { describe, expect, jest, test } from "bun:test";
import { loadCoreConfig, type MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../src/approval/gate.ts";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { type FileDiffInfo, OpenCode, type OpenCodeClient } from "../src/opencode/client/sdk.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";
import {
  type OpenCodeModelGuardDeps,
  runOpenCodeWithModel,
} from "../src/opencode/execution/execution.ts";
import {
  type OpenCodeTurnDispatch,
  runEphemeralOpenCodeDispatch,
  runPersistentOpenCodeTurn,
} from "../src/opencode/execution/turn-runner.ts";
import {
  ensurePersistentRemoteSession,
  removeRemoteSession,
  revertRemoteToUserTurnCount,
} from "../src/opencode/session/lifecycle.ts";

type EventPayload = { type?: string; data?: Record<string, unknown> };

class FakeEventStream {
  private readonly queue: EventPayload[] = [];
  private readonly waiters: Array<(result: IteratorResult<EventPayload>) => void> = [];
  private closed = false;
  activeConsumers = 0;

  constructor(
    private readonly connectError?: Error,
    private readonly firstEvent: EventPayload = { type: "connected" },
  ) {}

  push(event: EventPayload) {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ done: false, value: event });
    else this.queue.push(event);
  }

  close() {
    this.closed = true;
    while (this.waiters.length > 0) {
      this.waiters.shift()!({ done: true, value: undefined });
    }
  }

  async *iterator(signal?: AbortSignal): AsyncGenerator<EventPayload> {
    this.activeConsumers += 1;
    const onAbort = () => this.close();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (this.connectError) throw this.connectError;
      yield this.firstEvent;
      while (true) {
        if (this.queue.length > 0) {
          yield this.queue.shift()!;
          continue;
        }
        if (this.closed || signal?.aborted) break;
        const next = await new Promise<IteratorResult<EventPayload>>((resolve) => {
          this.waiters.push(resolve);
        });
        if (next.done) break;
        yield next.value;
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.activeConsumers -= 1;
    }
  }
}

interface FakeClientOptions {
  onPrompt?: (input: {
    client: FakeOpenCodeClient;
    stream: FakeEventStream;
    method: "prompt" | "command" | "skill";
    input: Record<string, unknown>;
  }) => void | Promise<void>;
  onWait?: (signal?: AbortSignal) => void | Promise<void>;
  onDiff?: (signal?: AbortSignal) => void | Promise<void>;
  diffResult?: FileDiffInfo[];
  connectError?: Error;
  firstEvent?: EventPayload;
  contextMessages?: unknown[];
  createSessionId?: () => string;
}

class FakeOpenCodeClient {
  readonly calls: string[] = [];
  readonly promptInputs: Array<{ method: string; input: Record<string, unknown> }> = [];
  readonly streams: FakeEventStream[] = [];
  readonly waitSignals: Array<AbortSignal | undefined> = [];
  readonly diffSignals: Array<AbortSignal | undefined> = [];
  currentStream?: FakeEventStream;
  contextMessages: unknown[];
  cancelHook?: () => void;
  promptSessionId?: string;

  constructor(private readonly options: FakeClientOptions = {}) {
    this.contextMessages = options.contextMessages ?? [];
  }

  event = {
    subscribe: ({ signal }: { signal?: AbortSignal } = {}) => {
      const stream = new FakeEventStream(
        this.options.connectError,
        this.options.firstEvent ?? { type: "connected" },
      );
      this.streams.push(stream);
      this.currentStream = stream;
      return {
        [Symbol.asyncIterator]: () => stream.iterator(signal),
      };
    },
  };

  server = {
    info: async () => ({ version: "2.5.1" }),
  };

  session = {
    create: async (input: Record<string, unknown>) => {
      this.calls.push("session.create");
      const id = this.options.createSessionId?.() ?? `ses_${this.calls.length}`;
      this.promptInputs.push({ method: "create", input });
      return { id };
    },
    get: async () => ({ id: "ses_existing" }),
    update: async () => {
      this.calls.push("session.update");
      return {};
    },
    remove: async (_args: unknown, opts?: { signal?: AbortSignal }) => {
      this.calls.push("session.remove");
      expect(opts?.signal).toBeDefined();
    },
    interrupt: async () => {
      this.calls.push("session.interrupt");
    },
    prompt: async (input: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      await this.dispatch("prompt", input, opts);
    },
    command: async (input: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      await this.dispatch("command", input, opts);
    },
    wait: async (_input: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      this.calls.push("session.wait");
      this.waitSignals.push(opts?.signal);
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
      await this.options.onWait?.(opts?.signal);
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    },
    diff: async (_input: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
      this.calls.push("session.diff");
      this.diffSignals.push(opts?.signal);
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
      await this.options.onDiff?.(opts?.signal);
      if (opts?.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
      return this.options.diffResult ?? [];
    },
    context: async () => this.contextMessages,
    switchModel: async () => {
      this.calls.push("session.switchModel");
    },
    move: async () => {
      this.calls.push("session.move");
    },
    revert: {
      stage: async () => {
        this.calls.push("session.revert.stage");
      },
      commit: async () => {
        this.calls.push("session.revert.commit");
      },
    },
  };

  experimental = {
    session: {
      skill: async (input: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
        await this.dispatch("skill", input, opts);
      },
    },
  };

  permission = {
    reply: async (input: Record<string, unknown>) => {
      this.calls.push(`permission.reply:${String(input.decision)}`);
    },
  };

  private async dispatch(
    method: "prompt" | "command" | "skill",
    input: Record<string, unknown>,
    opts?: { signal?: AbortSignal },
  ) {
    this.calls.push(`session.${method}`);
    this.promptInputs.push({ method, input });
    if (opts?.signal?.aborted) throw new Error("aborted");
    this.promptSessionId = String(input.sessionID ?? "");
    const onAbort = () => {
      this.cancelHook?.();
    };
    opts?.signal?.addEventListener("abort", onAbort, { once: true });
    const stream = this.currentStream;
    if (!stream) throw new Error("prompt submitted without subscription");
    try {
      if (this.options.onPrompt) {
        await this.options.onPrompt({ client: this, stream, method, input });
      }
    } finally {
      opts?.signal?.removeEventListener("abort", onAbort);
    }
  }

  asClient(): OpenCodeClient {
    return this as unknown as OpenCodeClient;
  }
}

const NOW = new Date().toISOString();
const session: Session = {
  id: "session-runner-1",
  mode: "code",
  title: "Runner test",
  workspacePath: "/tmp/workspace",
  mastraThreadId: "thread-1",
  opencodeSessionId: null,
  modelTier: "cloud-fast",
  createdAt: NOW,
  updatedAt: NOW,
};

const model = { providerID: "deepseek-direct", id: "deepseek/test" } as const;

function createBus() {
  const events: Array<{ sessionId: string; event: string; payload: Record<string, unknown> }> = [];
  const bus = new SSEEventBus();
  const originalEmit = bus.emit.bind(bus);
  bus.emit = ((sessionId: string, event: string, payload: Record<string, unknown>) => {
    events.push({ sessionId, event, payload });
    return originalEmit(sessionId, event, payload);
  }) as typeof bus.emit;
  return { bus, events };
}

function authoritativeContext(text: string, assistantId = "asst-1") {
  return [
    {
      id: "user-1",
      type: "user",
      time: { created: Date.now() },
      content: [{ type: "text", text: "prompt" }],
    },
    {
      id: assistantId,
      type: "assistant",
      time: { created: Date.now() },
      finish: "stop",
      content: [{ type: "text", text }],
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  ];
}

function successEvents(assistantId = "asst-1") {
  return [
    {
      type: "session.text.started",
      data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0 },
    },
    {
      type: "session.text.delta",
      data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0, delta: "live " },
    },
    {
      type: "session.text.delta",
      data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0, delta: "text" },
    },
    {
      type: "session.text.ended",
      data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0, text: "live text" },
    },
    { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
    { type: "session.idle", data: { sessionID: "ses_1" } },
  ];
}

describe("OpenCode turn runner shared execution adapter (P1-02)", () => {
  test("ephemeral prompt subscribes before submit, reconciles final text once, and cleans subscriptions", async () => {
    const assistantId = "asst-success";
    let subscribedBeforePrompt = false;
    const client = new FakeOpenCodeClient({
      contextMessages: authoritativeContext("authoritative final", assistantId),
      onPrompt: async ({ client: fake, stream, input }) => {
        subscribedBeforePrompt = fake.streams.length === 1 && stream.activeConsumers === 1;
        // Duplicate terminal/progress events must not duplicate the final result.
        for (const event of successEvents(assistantId)) stream.push(event as EventPayload);
        stream.push({ type: "session.idle", data: { sessionID: String(input.sessionID) } });
      },
    });
    const { bus, events } = createBus();
    const result = await runEphemeralOpenCodeDispatch(
      {
        config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
        bus,
        approvalGate: {
          requireApproval: async () => ({ approved: true }),
        } as unknown as ApprovalGate,
        resolveClient: async () => client.asClient(),
      },
      session,
      "/tmp/workspace",
      { kind: "prompt", text: "hello" } satisfies OpenCodeTurnDispatch,
      "assistant-1",
      model,
      undefined,
    );

    expect(subscribedBeforePrompt).toBe(true);
    expect(client.calls.filter((call) => call === "session.prompt")).toHaveLength(1);
    expect(client.calls.filter((call) => call === "session.create")).toHaveLength(1);
    expect(client.calls).not.toContain("session.remove");
    expect(result.text).toBe("authoritative final");
    expect(result.authoritative).toBe(true);
    expect(result.interrupted).toBe(false);
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5 });
    // Ephemeral delegation does not stream transcript parts onto the Matrix bus.
    expect(events.filter((event) => event.event === "message.part.delta")).toHaveLength(0);
    await Bun.sleep(0);
    expect(client.streams[0]!.activeConsumers).toBe(0);
  });

  test("persistent command reuses the persisted remote session and emits live transcript parts", async () => {
    const { bus, events } = createBus();
    const updatedSessions: string[] = [];
    let nextSession = 0;
    const client = new FakeOpenCodeClient({
      createSessionId: () => `ses_${++nextSession}`,
      onPrompt: async ({ stream }) => {
        for (const event of successEvents("asst-persistent")) {
          stream.push({
            ...event,
            data: { ...event.data, sessionID: "ses_1" },
          } as EventPayload);
        }
      },
    });
    const store = {
      updateOpenCodeSessionId: async (_sessionId: string, remoteId: string) => {
        updatedSessions.push(remoteId);
      },
    } as unknown as MatrixPostgresStore;
    const ctx = {
      config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
      bus,
      approvalGate: {
        requireApproval: async () => ({ approved: true }),
      } as unknown as ApprovalGate,
      resolveClient: async () => client.asClient(),
      store,
      ensuredSessions: new Map<string, { workspacePath: string; modelKey?: string }>(),
    };
    const persistentSession = { ...session, opencodeSessionId: "ses_1" };
    const result = await runPersistentOpenCodeTurn(
      ctx,
      persistentSession,
      "/tmp/workspace",
      { kind: "command", name: "review", text: "src/index.ts" },
      "assistant-cmd",
      { providerID: "deepseek-direct", id: "deepseek/other" },
      undefined,
    );

    expect(result.text).toContain("live text");
    expect(result.authoritative).toBe(false);
    expect(client.promptInputs.some((entry) => entry.method === "command")).toBe(true);
    expect(client.calls).toContain("session.switchModel");
    expect(events.some((event) => event.event === "message.part.started")).toBe(true);
    expect(events.some((event) => event.event === "message.part.delta")).toBe(true);
    // Existing persisted session was rehydrated, not recreated or overwritten.
    expect(updatedSessions).toEqual([]);
    await Bun.sleep(0);
    expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
  });

  test("permission requests are answered once with reject/once and never always", async () => {
    for (const approved of [true, false]) {
      const client = new FakeOpenCodeClient({
        onPrompt: async ({ client: fake, stream }) => {
          stream.push({
            type: "permission.asked",
            data: {
              sessionID: "ses_1",
              id: "perm-1",
              action: "shell",
              resources: ["rm -rf /tmp/x"],
              message: "Run command?",
            },
          });
          await Bun.sleep(5);
          for (const event of successEvents("asst-perm")) stream.push(event as EventPayload);
        },
      });
      const { bus } = createBus();
      const result = await runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved }),
          } as unknown as ApprovalGate,
          resolveClient: async () => client.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "run" },
        "assistant-perm",
        model,
        undefined,
      );
      expect(result.error).toBeUndefined();
      expect(client.calls.filter((call) => call.startsWith("permission.reply"))).toEqual([
        `permission.reply:${approved ? "once" : "reject"}`,
      ]);
    }
  });

  test("cancellation interrupts the remote session and returns an interrupted result", async () => {
    const client = new FakeOpenCodeClient({
      onPrompt: async ({ client: fake }) => {
        await new Promise<void>((_, reject) => {
          // Simulate a long-running turn that only settles when interrupted.
          fake.cancelHook = () => reject(new Error("interrupted"));
        });
      },
    });
    const { bus } = createBus();
    const controller = new AbortController();
    const pending = runEphemeralOpenCodeDispatch(
      {
        config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
        bus,
        approvalGate: {
          requireApproval: async () => ({ approved: true }),
        } as unknown as ApprovalGate,
        resolveClient: async () => client.asClient(),
      },
      session,
      "/tmp/workspace",
      { kind: "prompt", text: "long task" },
      "assistant-cancel",
      model,
      controller.signal,
    );
    await Bun.sleep(10);
    controller.abort();
    const result = await pending;
    expect(result.interrupted).toBe(true);
    expect(client.calls).toContain("session.interrupt");
    await Bun.sleep(0);
    expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
  });

  test("timeout, stream disconnect and offline OpenCode all terminate with explicit errors", async () => {
    // Timeout: prompt stays pending until the turn deadline aborts it.
    const timeoutClient = new FakeOpenCodeClient({
      onPrompt: async ({ client: fake }) => {
        await new Promise<void>((_, reject) => {
          fake.cancelHook = () => reject(new Error("aborted"));
        });
      },
    });
    const { bus: timeoutBus } = createBus();
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "40" }),
          bus: timeoutBus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => timeoutClient.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "slow" },
        "assistant-timeout",
        model,
        undefined,
      ),
    ).rejects.toThrow(/timed out/);
    expect(timeoutClient.calls).toContain("session.interrupt");
    await Bun.sleep(0);
    expect(timeoutClient.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);

    // Stream disconnect: SSE closes while prompt is still pending.
    const disconnectClient = new FakeOpenCodeClient({
      onPrompt: async ({ stream }) => {
        stream.close();
        await new Promise<void>(() => {});
      },
    });
    const { bus: disconnectBus } = createBus();
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus: disconnectBus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => disconnectClient.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "disconnect" },
        "assistant-disconnect",
        model,
        undefined,
      ),
    ).rejects.toThrow(/stream disconnected/);
    expect(disconnectClient.calls).toContain("session.interrupt");
    await Bun.sleep(0);
    expect(disconnectClient.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);

    // Stream disconnect after the prompt HTTP request already returned: HTTP
    // settlement alone must not be mistaken for remote agent completion.
    const resolvedThenDisconnectClient = new FakeOpenCodeClient({
      onPrompt: ({ stream }) => {
        // Return immediately (HTTP request fulfilled), then drop SSE without
        // ever emitting a terminal agent event.
        setTimeout(() => stream.close(), 10);
      },
    });
    const { bus: resolvedDisconnectBus } = createBus();
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus: resolvedDisconnectBus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => resolvedThenDisconnectClient.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "disconnect after http resolve" },
        "assistant-disconnect-after-http",
        model,
        undefined,
      ),
    ).rejects.toThrow(/stream disconnected/);
    expect(resolvedThenDisconnectClient.calls).toContain("session.interrupt");
    await Bun.sleep(0);
    expect(
      resolvedThenDisconnectClient.streams.every((stream) => stream.activeConsumers === 0),
    ).toBe(true);

    // Offline: client resolution failure never subscribes or submits.
    const { bus: offlineBus } = createBus();
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus: offlineBus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => {
            throw new Error("connection refused");
          },
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "offline" },
        "assistant-offline",
        model,
        undefined,
      ),
    ).rejects.toThrow("connection refused");
  });

  test("SSE closing naturally after agent completion or idle is not a disconnect", async () => {
    for (const terminalEvents of [
      [
        {
          type: "session.text.started",
          data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0 },
        },
        {
          type: "session.text.ended",
          data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0, text: "done" },
        },
        { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
      ],
      [
        {
          type: "session.text.started",
          data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0 },
        },
        {
          type: "session.text.ended",
          data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0, text: "done" },
        },
        { type: "session.idle", data: { sessionID: "ses_1" } },
      ],
    ]) {
      const client = new FakeOpenCodeClient({
        contextMessages: authoritativeContext("authoritative after close", "asst-close"),
        onPrompt: async ({ stream }) => {
          for (const event of terminalEvents) stream.push(event as EventPayload);
          stream.close();
        },
      });
      const { bus } = createBus();
      const result = await runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => client.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "completed then close" },
        "assistant-close",
        model,
        undefined,
      );
      expect(result.text).toBe("authoritative after close");
      expect(result.authoritative).toBe(true);
      expect(result.interrupted).toBe(false);
      expect(client.calls).toContain("session.wait");
      expect(client.calls).not.toContain("session.interrupt");
      expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
    }
  });

  test("ephemeral dispatch never touches persistent session state and persistent lifecycle operations use native SDK", async () => {
    const client = new FakeOpenCodeClient({
      contextMessages: [
        { id: "u1", type: "user", time: { created: 1 }, content: [] },
        { id: "u2", type: "user", time: { created: 2 }, content: [] },
        { id: "u3", type: "user", time: { created: 3 }, content: [] },
      ],
      onPrompt: async ({ stream }) => {
        for (const event of successEvents("asst-lifecycle")) {
          stream.push(event as EventPayload);
        }
      },
    });

    const { bus } = createBus();
    await runEphemeralOpenCodeDispatch(
      {
        config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
        bus,
        approvalGate: {
          requireApproval: async () => ({ approved: true }),
        } as unknown as ApprovalGate,
        resolveClient: async () => client.asClient(),
      },
      session,
      "/tmp/workspace",
      { kind: "prompt", text: "isolated" },
      "assistant-ephemeral",
      model,
      undefined,
    );
    expect(client.calls).toContain("session.create");
    expect(client.calls).not.toContain("session.remove");
    expect(client.calls).not.toContain("session.switchModel");

    // Persistent lifecycle mutations use the native SDK directly or stay in
    // the single session-lifecycle module.
    const created = await ensurePersistentRemoteSession(
      {
        store: {
          updateOpenCodeSessionId: async () => {},
        } as unknown as MatrixPostgresStore,
        ensuredSessions: new Map(),
      },
      client.asClient(),
      { ...session, opencodeSessionId: null },
      "/tmp/workspace",
      model,
    );
    expect(created).toMatch(/^ses_/);
    const engine = new OpenCodeV2Engine({
      config: loadCoreConfig({}),
    } as never);
    Object.assign(engine, { resolveClient: async () => client.asClient() });
    await engine.syncSessionTitle({ ...session, opencodeSessionId: created }, "New title");
    expect(client.calls).toContain("session.update");
    const reverted = await revertRemoteToUserTurnCount(client.asClient(), created, 1, false);
    expect(reverted.reverted).toBe(true);
    expect(client.calls).toEqual(
      expect.arrayContaining(["session.revert.stage", "session.revert.commit"]),
    );
    await removeRemoteSession(client.asClient(), created);
    expect(client.calls).toContain("session.remove");
  });

  test("SDK forwards RequestOptions.signal to underlying fetch for cancelable requests", async () => {
    const seenSignals: Array<AbortSignal | undefined> = [];
    const sdkClient = OpenCode.make({
      baseUrl: "http://opencode.test",
      fetch: async (_input, init) => {
        const signal = init?.signal ?? undefined;
        seenSignals.push(signal);
        if (signal?.aborted) throw signal.reason ?? new Error("aborted");
        return await new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
            once: true,
          });
        });
      },
    });

    const calls: Array<(signal: AbortSignal) => Promise<unknown>> = [
      (signal) => sdkClient.server.info({ signal }),
      (signal) => sdkClient.session.wait({ sessionID: "ses_1" }, { signal }),
      (signal) => sdkClient.session.diff({ sessionID: "ses_1" }, { signal }),
      (signal) => sdkClient.session.interrupt({ sessionID: "ses_1" }, { signal }),
    ];
    for (const call of calls) {
      const controller = new AbortController();
      const pending = call(controller.signal);
      controller.abort();
      await expect(pending).rejects.toBeDefined();
      expect(seenSignals.at(-1)).toBe(controller.signal);
    }

    // SharedEvents forwards its per-connection signal to the raw SSE fetch.
    const seenBeforeSubscribe = seenSignals.length;
    const subscribeController = new AbortController();
    const subscription = sdkClient.event
      .subscribe({ signal: subscribeController.signal })
      [Symbol.asyncIterator]();
    const pendingNext = subscription.next();
    for (let i = 0; i < 20 && seenSignals.length === seenBeforeSubscribe; i++) {
      await Promise.resolve();
    }
    expect(seenSignals.length).toBeGreaterThan(seenBeforeSubscribe);
    const sseSignal = seenSignals.at(-1)!;
    expect(sseSignal.aborted).toBe(false);
    subscribeController.abort();
    await expect(pendingNext).resolves.toEqual({ done: true, value: undefined });
    expect(sseSignal.aborted).toBe(true);
  });

  test("session.wait timeout aborts the SDK request signal, interrupts remote, and clears timers", async () => {
    jest.useFakeTimers();
    try {
      const waitStarted = Promise.withResolvers<void>();
      let waitSignal: AbortSignal | undefined;
      const client = new FakeOpenCodeClient({
        contextMessages: authoritativeContext("after wait timeout", "asst-wait"),
        onPrompt: async ({ stream }) => {
          for (const event of successEvents("asst-wait")) {
            if (event.type === "session.idle") continue;
            stream.push(event as EventPayload);
          }
          stream.close();
        },
        onWait: (signal) => {
          waitSignal = signal;
          waitStarted.resolve();
          return new Promise<void>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
              once: true,
            });
          });
        },
      });
      const { bus } = createBus();
      const pending = runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "60000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => client.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "wait timeout" },
        "assistant-wait",
        model,
        undefined,
      );
      await waitStarted.promise;
      expect(client.calls).toContain("session.wait");
      expect(waitSignal).toBeInstanceOf(AbortSignal);
      expect(waitSignal!.aborted).toBe(false);

      jest.advanceTimersByTime(5_000);
      const result = await pending;

      expect(waitSignal!.aborted).toBe(true);
      expect(result.text).toBe("after wait timeout");
      expect(client.calls).toContain("session.interrupt");
      expect(client.diffSignals).toHaveLength(1);
      expect(client.diffSignals[0]!.aborted).toBe(false);
      await Promise.resolve();
      expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
      // Remaining timers belong to the follow-up interrupt/diff requests; once
      // their native AbortSignal.timeout windows elapse, none are left.
      jest.advanceTimersByTime(5_000);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("session.diff timeout aborts its own signal and falls back to an empty diff", async () => {
    jest.useFakeTimers();
    try {
      const diffStarted = Promise.withResolvers<void>();
      let diffSignal: AbortSignal | undefined;
      const client = new FakeOpenCodeClient({
        contextMessages: authoritativeContext("diff timeout", "asst-diff"),
        onPrompt: async ({ stream }) => {
          for (const event of successEvents("asst-diff")) stream.push(event as EventPayload);
          stream.close();
        },
        onDiff: (signal) => {
          diffSignal = signal;
          diffStarted.resolve();
          return new Promise<void>((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
              once: true,
            });
          });
        },
      });
      const { bus, events } = createBus();
      const pending = runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "60000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => client.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "diff timeout" },
        "assistant-diff",
        model,
        undefined,
      );
      await diffStarted.promise;
      expect(diffSignal).toBeInstanceOf(AbortSignal);
      expect(diffSignal!.aborted).toBe(false);

      jest.advanceTimersByTime(5_000);
      const result = await pending;

      expect(diffSignal!.aborted).toBe(true);
      expect(result.text).toBe("diff timeout");
      expect(events.filter((event) => event.event === "code.diff")).toHaveLength(0);
      expect(client.diffSignals).toHaveLength(1);
      await Promise.resolve();
      expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("user cancellation interrupts remote but still syncs diffs with an un-aborted cleanup signal", async () => {
    const controller = new AbortController();
    let diffSignal: AbortSignal | undefined;
    const client = new FakeOpenCodeClient({
      onPrompt: async ({ client: fake }) => {
        await new Promise<void>((_, reject) => {
          fake.cancelHook = () => reject(new Error("interrupted"));
        });
      },
      onDiff: (signal) => {
        diffSignal = signal;
      },
      diffResult: [
        {
          file: "src/a.ts",
          patch: "@@ -1 +1 @@",
          additions: 1,
          deletions: 0,
          status: "modified",
        },
      ],
    });
    const { bus, events } = createBus();
    const pending = runEphemeralOpenCodeDispatch(
      {
        config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
        bus,
        approvalGate: {
          requireApproval: async () => ({ approved: true }),
        } as unknown as ApprovalGate,
        resolveClient: async () => client.asClient(),
      },
      session,
      "/tmp/workspace",
      { kind: "prompt", text: "cancel then diff" },
      "assistant-cancel-diff",
      model,
      controller.signal,
    );
    await Bun.sleep(10);
    controller.abort();
    const result = await pending;

    expect(result.interrupted).toBe(true);
    expect(client.calls).toContain("session.interrupt");
    expect(diffSignal).toBeInstanceOf(AbortSignal);
    expect(diffSignal!.aborted).toBe(false);
    expect(
      events.some((event) => event.event === "code.diff" && event.payload.filePath === "src/a.ts"),
    ).toBe(true);
  });

  test("pre-aborted execution signal rejects before resolving the client or starting requests", async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new FakeOpenCodeClient();
    const { bus } = createBus();
    let resolvedClient = false;
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => {
            resolvedClient = true;
            return client.asClient();
          },
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "already aborted" },
        "assistant-preabort",
        model,
        controller.signal,
      ),
    ).rejects.toThrow(/aborted before start/i);
    expect(resolvedClient).toBe(false);
    expect(client.calls).toEqual([]);
  });

  test("wait and diff request failures degrade without failing the turn", async () => {
    const client = new FakeOpenCodeClient({
      contextMessages: authoritativeContext("degraded ok", "asst-request-errors"),
      onPrompt: async ({ stream }) => {
        for (const event of successEvents("asst-request-errors")) {
          stream.push(event as EventPayload);
        }
        stream.close();
      },
      onWait: () => {
        throw new Error("wait failed");
      },
      onDiff: () => {
        throw new Error("diff failed");
      },
    });
    const { bus } = createBus();
    const result = await runEphemeralOpenCodeDispatch(
      {
        config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
        bus,
        approvalGate: {
          requireApproval: async () => ({ approved: true }),
        } as unknown as ApprovalGate,
        resolveClient: async () => client.asClient(),
      },
      session,
      "/tmp/workspace",
      { kind: "prompt", text: "request errors" },
      "assistant-request-errors",
      model,
      undefined,
    );
    expect(result.text).toBe("degraded ok");
    expect(result.interrupted).toBe(false);
    expect(client.waitSignals).toHaveLength(1);
    expect(client.diffSignals).toHaveLength(1);
  });

  test("SSE connection failure rejects, closes the subscription, and still runs diff cleanup", async () => {
    const client = new FakeOpenCodeClient({ connectError: new Error("connect refused") });
    const { bus } = createBus();
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => client.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "connect failure" },
        "assistant-connect",
        model,
        undefined,
      ),
    ).rejects.toThrow(/connect refused/);
    expect(client.calls).not.toContain("session.prompt");
    expect(client.waitSignals).toHaveLength(0);
    expect(client.diffSignals).toHaveLength(1);
    expect(client.diffSignals[0]!.aborted).toBe(false);
    await Bun.sleep(0);
    expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
  });

  test("persistent skill handles tools, permissions, duplicates, and foreign-session events", async () => {
    let approvals = 0;
    const client = new FakeOpenCodeClient({
      createSessionId: () => "ses_persist",
      onPrompt: async ({ stream, method }) => {
        expect(method).toBe("skill");
        const own = { sessionID: "ses_persist", assistantMessageID: "asst-skill", ordinal: 0 };
        stream.push({
          type: "session.text.delta",
          data: { ...own, sessionID: "ses_other", delta: "FOREIGN" },
        });
        stream.push({ type: "session.text.started", data: own });
        stream.push({ type: "session.text.started", data: own });
        stream.push({ type: "session.text.delta", data: { ...own, delta: "A" } });
        stream.push({ type: "session.text.delta", data: { ...own, delta: "B" } });
        stream.push({ type: "session.text.ended", data: { ...own, text: "AB" } });
        stream.push({ type: "session.text.ended", data: { ...own, text: "AB" } });
        stream.push({ type: "session.text.delta", data: { ...own, delta: "LATE" } });
        stream.push({ type: "session.reasoning.started", data: own });
        stream.push({ type: "session.reasoning.delta", data: { ...own, delta: "think" } });
        stream.push({ type: "session.reasoning.ended", data: { ...own, text: "think" } });
        stream.push({
          type: "session.tool.input.started",
          data: { sessionID: "ses_persist", id: "tool-1", name: "shell" },
        });
        stream.push({
          type: "session.tool.called",
          data: { sessionID: "ses_persist", id: "tool-1", input: { command: "echo ok" } },
        });
        stream.push({
          type: "permission.asked",
          data: {
            sessionID: "ses_persist",
            id: "perm-1",
            action: "shell",
            resources: ["echo ok"],
            message: "Allow command?",
          },
        });
        stream.push({
          type: "permission.asked",
          data: {
            sessionID: "ses_persist",
            id: "perm-1",
            action: "shell",
            resources: ["echo ok"],
            message: "Allow command?",
          },
        });
        await Bun.sleep(5);
        stream.push({
          type: "session.tool.success",
          data: {
            sessionID: "ses_persist",
            id: "tool-1",
            content: [{ type: "text", text: "ok" }],
          },
        });
        stream.push({
          type: "session.tool.success",
          data: {
            sessionID: "ses_persist",
            id: "tool-1",
            content: [{ type: "text", text: "ok" }],
          },
        });
        stream.push({
          type: "session.usage.updated",
          data: { sessionID: "ses_persist", tokens: { input: 10, output: 5, reasoning: 2 } },
        });
        stream.push({ type: "session.execution.succeeded", data: { sessionID: "ses_persist" } });
        stream.push({ type: "session.idle", data: { sessionID: "ses_persist" } });
        stream.close();
      },
    });
    const { bus, events } = createBus();
    const ctx = {
      config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
      bus,
      approvalGate: {
        requireApproval: async () => {
          approvals += 1;
          return { approved: true };
        },
      } as unknown as ApprovalGate,
      resolveClient: async () => client.asClient(),
      store: { updateOpenCodeSessionId: async () => {} } as unknown as MatrixPostgresStore,
      ensuredSessions: new Map<string, { workspacePath: string; modelKey?: string }>(),
    };
    const result = await runPersistentOpenCodeTurn(
      ctx,
      { ...session, opencodeSessionId: "ses_persist" },
      "/tmp/workspace",
      { kind: "skill", id: "tdd", resume: true },
      "assistant-skill",
      model,
      undefined,
    );

    expect(result.text).toBe("AB");
    expect(result.reasoning).toBe("think");
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 7 });
    expect(result.authoritative).toBe(false);
    expect(client.promptInputs.some((entry) => entry.method === "skill")).toBe(true);
    expect(approvals).toBe(1);
    expect(client.calls.filter((call) => call === "permission.reply:once")).toHaveLength(1);

    const deltas = events.filter((event) => event.event === "message.part.delta");
    expect(deltas.some((event) => event.sessionId !== session.id)).toBe(false);
    expect(deltas.some((event) => event.payload.delta === "FOREIGN")).toBe(false);
    expect(
      deltas.filter((event) => event.payload.kind === "text").map((event) => event.payload.delta),
    ).toEqual(["A", "B"]);
    expect(
      events.filter(
        (event) =>
          event.event === "message.part.started" &&
          event.payload.part &&
          (event.payload.part as { partId?: string }).partId === "asst-skill:0" &&
          (event.payload.part as { kind?: string }).kind === "text",
      ),
    ).toHaveLength(1);
    const toolUpdates = events.filter(
      (event) =>
        event.event === "message.part.updated" &&
        (event.payload.part as { kind?: string } | undefined)?.kind === "tool" &&
        (event.payload.part as { status?: string }).status === "success",
    );
    expect(toolUpdates).toHaveLength(1);
    expect((toolUpdates[0]!.payload.part as { result?: unknown }).result).toBe("ok");
    await Bun.sleep(0);
    expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
  });

  test("fast first token event is preserved when it arrives during SSE priming", async () => {
    const client = new FakeOpenCodeClient({
      firstEvent: {
        type: "session.text.delta",
        data: {
          sessionID: "ses_1",
          assistantMessageID: "asst-fast",
          ordinal: 0,
          delta: "fast",
        },
      },
      onPrompt: async ({ stream }) => {
        stream.push({ type: "session.execution.succeeded", data: { sessionID: "ses_1" } });
        stream.push({ type: "session.idle", data: { sessionID: "ses_1" } });
        stream.close();
      },
    });
    const { bus } = createBus();
    const result = await runEphemeralOpenCodeDispatch(
      {
        config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
        bus,
        approvalGate: {
          requireApproval: async () => ({ approved: true }),
        } as unknown as ApprovalGate,
        resolveClient: async () => client.asClient(),
      },
      session,
      "/tmp/workspace",
      { kind: "prompt", text: "fast" },
      "assistant-fast",
      model,
      undefined,
    );
    expect(result.text).toBe("fast");
    expect(result.authoritative).toBe(false);
  });

  test("remote execution failure rejects but still syncs workspace diffs", async () => {
    const client = new FakeOpenCodeClient({
      onPrompt: async ({ stream }) => {
        stream.push({
          type: "session.execution.failed",
          data: { sessionID: "ses_1", message: "remote execution failed" },
        });
      },
      diffResult: [
        {
          file: "src/failed.ts",
          patch: "@@ -1 +1 @@",
          additions: 1,
          deletions: 1,
          status: "modified",
        },
      ],
    });
    const { bus, events } = createBus();
    await expect(
      runEphemeralOpenCodeDispatch(
        {
          config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
          bus,
          approvalGate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          resolveClient: async () => client.asClient(),
        },
        session,
        "/tmp/workspace",
        { kind: "prompt", text: "fail" },
        "assistant-failed",
        model,
        undefined,
      ),
    ).rejects.toThrow("remote execution failed");
    expect(client.calls).toContain("session.diff");
    expect(
      events.some(
        (event) => event.event === "code.diff" && event.payload.filePath === "src/failed.ts",
      ),
    ).toBe(true);
    await Bun.sleep(0);
    expect(client.streams.every((stream) => stream.activeConsumers === 0)).toBe(true);
  });

  test("concurrent persistent sessions do not cross-stream events", async () => {
    const makePersistentClient = (remoteId: string, text: string) =>
      new FakeOpenCodeClient({
        onPrompt: async ({ stream }) => {
          const data = {
            sessionID: remoteId,
            assistantMessageID: `asst-${remoteId}`,
            ordinal: 0,
          };
          await Bun.sleep(5);
          stream.push({ type: "session.text.started", data });
          stream.push({ type: "session.text.delta", data: { ...data, delta: text } });
          stream.push({ type: "session.text.ended", data: { ...data, text } });
          stream.push({ type: "session.execution.succeeded", data: { sessionID: remoteId } });
          stream.push({ type: "session.idle", data: { sessionID: remoteId } });
          stream.close();
        },
      });
    const clientA = makePersistentClient("ses_A", "alpha");
    const clientB = makePersistentClient("ses_B", "beta");
    const { bus, events } = createBus();
    const makeCtx = (client: FakeOpenCodeClient) => ({
      config: loadCoreConfig({ OPENCODE_TIMEOUT_MS: "5000" }),
      bus,
      approvalGate: {
        requireApproval: async () => ({ approved: true }),
      } as unknown as ApprovalGate,
      resolveClient: async () => client.asClient(),
      store: { updateOpenCodeSessionId: async () => {} } as unknown as MatrixPostgresStore,
      ensuredSessions: new Map<string, { workspacePath: string; modelKey?: string }>(),
    });
    const [resultA, resultB] = await Promise.all([
      runPersistentOpenCodeTurn(
        makeCtx(clientA),
        { ...session, id: "matrix-A", opencodeSessionId: "ses_A" },
        "/tmp/workspace",
        { kind: "prompt", text: "A" },
        "assistant-A",
        model,
        undefined,
      ),
      runPersistentOpenCodeTurn(
        makeCtx(clientB),
        { ...session, id: "matrix-B", opencodeSessionId: "ses_B" },
        "/tmp/workspace",
        { kind: "prompt", text: "B" },
        "assistant-B",
        model,
        undefined,
      ),
    ]);
    expect(resultA.text).toBe("alpha");
    expect(resultB.text).toBe("beta");
    const deltasFor = (sessionId: string) =>
      events
        .filter((event) => event.event === "message.part.delta" && event.sessionId === sessionId)
        .map((event) => event.payload.delta);
    expect(deltasFor("matrix-A")).toEqual(["alpha"]);
    expect(deltasFor("matrix-B")).toEqual(["beta"]);
  });

  test("local model turns use the shared hardware guard for ephemeral and persistent paths", async () => {
    const guardCalls: string[] = [];
    const deps = {
      modelRouter: {
        executeWithGuard: async (_resolved: unknown, label: string, fn: () => Promise<unknown>) => {
          guardCalls.push(label);
          return fn();
        },
      },
      localModels: { ensureLoaded: async () => {} },
      vlmModels: { ensureLoaded: async () => {} },
    } as unknown as OpenCodeModelGuardDeps;
    const localModel = { provider: "mlx", modelId: "qwen", isLocal: true, model: {} } as never;
    const cloudModel = { provider: "deepseek", modelId: "ds", isLocal: false, model: {} } as never;

    await runOpenCodeWithModel({
      deps,
      resolved: localModel,
      session,
      run: async () => "ok",
    });
    await runOpenCodeWithModel({
      deps,
      resolved: cloudModel,
      session,
      run: async () => "cloud",
    });
    expect(guardCalls).toEqual(["opencode:mlx:session-runner-1"]);
  });
});
