import { describe, expect, test } from "bun:test";
import type { OpenCodeClient } from "@opencode/client";
import { loadCoreConfig, type MatrixPostgresStore } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../src/approval/gate.ts";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import {
  ensurePersistentRemoteSession,
  removeRemoteSession,
  revertRemoteToUserTurnCount,
  syncSessionTitle,
} from "../src/engines/opencode-session-lifecycle.ts";
import {
  runEphemeralOpenCodeDispatch,
  runPersistentOpenCodeTurn,
  type OpenCodeTurnDispatch,
} from "../src/engines/opencode-turn-runner.ts";
import {
  runOpenCodeWithModel,
  type OpenCodeModelGuardDeps,
} from "../src/engines/opencode-execution.ts";

type EventPayload = { type?: string; data?: Record<string, unknown> };

class FakeEventStream {
  private readonly queue: EventPayload[] = [];
  private readonly waiters: Array<(result: IteratorResult<EventPayload>) => void> = [];
  private closed = false;
  activeConsumers = 0;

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
      yield { type: "connected" };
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
  contextMessages?: unknown[];
  createSessionId?: () => string;
}

class FakeOpenCodeClient {
  readonly calls: string[] = [];
  readonly promptInputs: Array<{ method: string; input: Record<string, unknown> }> = [];
  readonly streams: FakeEventStream[] = [];
  currentStream?: FakeEventStream;
  contextMessages: unknown[];
  cancelHook?: () => void;
  promptSessionId?: string;

  constructor(private readonly options: FakeClientOptions = {}) {
    this.contextMessages = options.contextMessages ?? [];
  }

  event = {
    subscribe: ({ signal }: { signal?: AbortSignal } = {}) => {
      const stream = new FakeEventStream();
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
    wait: async () => {
      this.calls.push("session.wait");
    },
    diff: async () => [],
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
    { type: "session.text.started", data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0 } },
    { type: "session.text.delta", data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0, delta: "live " } },
    { type: "session.text.delta", data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0, delta: "text" } },
    { type: "session.text.ended", data: { sessionID: "ses_1", assistantMessageID: assistantId, ordinal: 0, text: "live text" } },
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
        approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
      approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
        approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
          approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
          approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
          approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
          approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
        { type: "session.text.started", data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0 } },
        { type: "session.text.ended", data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0, text: "done" } },
        { type: "session.execution.succeeded", data: { sessionID: "ses_1" } },
      ],
      [
        { type: "session.text.started", data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0 } },
        { type: "session.text.ended", data: { sessionID: "ses_1", assistantMessageID: "asst-close", ordinal: 0, text: "done" } },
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
          approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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
        approvalGate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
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

    // Persistent lifecycle mutations stay in the single session-lifecycle module.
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
    await syncSessionTitle(client.asClient(), created, "New title");
    expect(client.calls).toContain("session.update");
    const reverted = await revertRemoteToUserTurnCount(client.asClient(), created, 1, false);
    expect(reverted.reverted).toBe(true);
    expect(client.calls).toEqual(
      expect.arrayContaining(["session.revert.stage", "session.revert.commit"]),
    );
    await removeRemoteSession(client.asClient(), created);
    expect(client.calls).toContain("session.remove");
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
