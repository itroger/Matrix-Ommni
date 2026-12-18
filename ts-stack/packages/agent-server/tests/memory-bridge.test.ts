import { describe, expect, test } from "bun:test";
import {
  EmbeddingProvider,
  loadCoreConfig,
  type MatrixPostgresStore,
} from "@matrix-agent/core-infra";
import type { Message, Session } from "@matrix-agent/shared-types";
import { Hono } from "hono";
import { Pool } from "pg";
import type { SSEEventBus } from "../src/bus/sse-bus.ts";
import type { MatrixMemoryEngine } from "../src/mastra/memory/mastra-memory.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";
import { bridgeMessageId, MemoryBridge } from "../src/opencode/session/memory-bridge.ts";
import { registerSessionRoutes } from "../src/routes/core/session-routes.ts";

interface StoredEngineNote {
  id: string;
  threadId: string;
  content: string;
  metadata: Record<string, unknown>;
  kind: string;
  sourceMode: string;
  createdAt: string;
}

class FakeMemoryEngine {
  readonly resourceId = "memory-bridge-test";
  readonly notes = new Map<string, StoredEngineNote>();
  readonly saveCalls: Array<{
    id?: string;
    threadId?: string | null;
    metadata?: Record<string, unknown>;
  }> = [];
  failOnCall?: (input: { id?: string; content: string }) => boolean;
  saveDelay?: () => Promise<void>;
  failThreadReads = false;
  resourceReadCalls = 0;
  threadReadCalls: string[] = [];
  listThreadMessagesCalls = 0;
  findThreadMessageIdsCalls: string[][] = [];
  deleteCalls: string[][] = [];
  workingMemory: string | null = "# User Profile";
  private noteClock = 0;
  readonly threads = new Map<
    string,
    {
      id: string;
      resourceId: string;
      title: string;
      metadata: Record<string, unknown>;
      createdAt: Date;
      updatedAt: Date;
    }
  >();
  readonly memory = {
    getWorkingMemory: async () => this.workingMemory,
    getThreadById: async (input: { threadId: string; resourceId?: string }) => {
      const thread = this.threads.get(input.threadId);
      if (!thread) return null;
      if (input.resourceId && thread.resourceId !== input.resourceId) return null;
      return thread;
    },
    saveThread: async (input: {
      thread: {
        id: string;
        resourceId: string;
        title: string;
        metadata: Record<string, unknown>;
        createdAt: Date;
        updatedAt: Date;
      };
    }) => {
      this.threads.set(input.thread.id, { ...input.thread });
      return input.thread;
    },
    updateThreadMetadata: async (input: {
      threadId: string;
      resourceId?: string;
      update: (thread: {
        metadata?: Record<string, unknown>;
      }) => Record<string, unknown> | undefined;
    }) => {
      const thread = this.threads.get(input.threadId);
      if (!thread) return null;
      if (input.resourceId && thread.resourceId !== input.resourceId) return null;
      const patch = input.update(thread);
      if (!patch) return thread;
      const updated = { ...thread, metadata: { ...thread.metadata, ...patch } };
      this.threads.set(input.threadId, updated);
      return updated;
    },
  };

  async findThreadMessageIds(threadId: string, messageIds: readonly string[]) {
    this.findThreadMessageIdsCalls.push([...messageIds]);
    return new Set(
      messageIds.filter((id) => {
        const note = this.notes.get(id);
        return note !== undefined && note.threadId === threadId;
      }),
    );
  }

  async listThreadMessages(threadId: string) {
    this.listThreadMessagesCalls += 1;
    return [...this.notes.values()]
      .filter((note) => note.threadId === threadId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((note) => ({
        id: note.id,
        role: "assistant",
        content: note.content,
        createdAt: note.createdAt,
        contextNote: true,
        metadata: note.metadata,
      }));
  }

  async saveContextNote(input: {
    sessionId?: string | null;
    threadId?: string | null;
    id?: string;
    content: string;
    kind?: string;
    sourceMode?: string;
    importance?: number;
    metadata?: Record<string, unknown>;
  }) {
    this.saveCalls.push({ id: input.id, threadId: input.threadId, metadata: input.metadata });
    if (this.failOnCall?.(input)) throw new Error("simulated memory write failure");
    if (this.saveDelay) await this.saveDelay();
    const threadId = input.threadId ?? input.sessionId ?? "matrix-working-memory-anchor";
    const id = input.id ?? crypto.randomUUID();
    this.noteClock += 1;
    this.notes.set(id, {
      id,
      threadId,
      content: input.content,
      metadata: {
        matrixKind: input.kind ?? "fact",
        matrixSourceMode: input.sourceMode ?? "chat",
        ...(input.metadata ?? {}),
      },
      kind: input.kind ?? "fact",
      sourceMode: input.sourceMode ?? "chat",
      createdAt: new Date(1_700_000_000_000 + this.noteClock * 1000).toISOString(),
    });
    return { id, threadId };
  }

  async deleteContextNotes(ids: readonly string[]) {
    this.deleteCalls.push([...ids]);
    let deleted = 0;
    for (const id of ids) {
      if (this.notes.delete(id)) deleted += 1;
    }
    return deleted;
  }

  private mapNote(note: StoredEngineNote) {
    return {
      id: note.id,
      sessionId: note.threadId,
      threadId: note.threadId,
      role: "assistant",
      sourceMode: note.sourceMode as "code" | "chat",
      kind: note.kind as "code_context",
      content: note.content,
      importance: 0.7,
      metadata: note.metadata,
      createdAt: note.createdAt,
    };
  }

  async listRecentMessages(options?: { limit?: number }) {
    this.resourceReadCalls += 1;
    const limit = options?.limit ?? 20;
    return [...this.notes.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((note) => this.mapNote(note));
  }

  async listThreadRecentMessages(options: { threadId: string; limit?: number }) {
    this.threadReadCalls.push(options.threadId);
    if (this.failThreadReads) throw new Error("thread read failed");
    const limit = options.limit ?? 20;
    return [...this.notes.values()]
      .filter((note) => note.threadId === options.threadId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((note) => this.mapNote(note));
  }
}

class FakeTranscriptStore {
  readonly sessions = new Map<string, Session>();
  readonly messages = new Map<string, Message[]>();
  private clock = 1_700_000_000_000;

  addSession(overrides: Partial<Session> & { id: string }): Session {
    const now = new Date(0).toISOString();
    const session: Session = {
      mode: "code",
      title: "Test session",
      workspacePath: "/tmp/workspace",
      mastraThreadId: null,
      opencodeSessionId: null,
      modelTier: "local",
      createdAt: now,
      updatedAt: now,
      ...overrides,
    };
    this.sessions.set(session.id, session);
    return session;
  }

  append(
    sessionId: string,
    input: {
      id?: string;
      role?: "user" | "assistant";
      content: string;
      mode?: "chat" | "code";
      metadata?: Record<string, unknown>;
    },
  ): Message {
    this.clock += 1000;
    const message = {
      id: input.id ?? crypto.randomUUID(),
      sessionId,
      role: input.role ?? "user",
      mode: input.mode ?? "code",
      platform: "web",
      content: input.content,
      metadata: input.metadata ?? {},
      createdAt: new Date(this.clock).toISOString(),
    } as Message;
    const existing = this.messages.get(sessionId) ?? [];
    existing.push(message);
    this.messages.set(sessionId, existing);
    return message;
  }

  async getSession(sessionId: string) {
    return this.sessions.get(sessionId) ?? null;
  }

  async listMessages(
    sessionId: string,
    limit = 100,
    cursor?: { beforeCreatedAt?: string; beforeId?: string },
  ): Promise<Message[]> {
    let rows = [...(this.messages.get(sessionId) ?? [])];
    if (cursor?.beforeCreatedAt) {
      const beforeTime = Date.parse(cursor.beforeCreatedAt);
      rows = rows.filter((message) => {
        const time = Date.parse(message.createdAt);
        if (time < beforeTime) return true;
        if (time > beforeTime) return false;
        return cursor.beforeId ? message.id < cursor.beforeId : false;
      });
    }
    return rows.slice(-limit);
  }

  truncate(sessionId: string, keepCount: number) {
    const rows = this.messages.get(sessionId) ?? [];
    this.messages.set(sessionId, rows.slice(0, keepCount));
  }

  asStore(): MatrixPostgresStore {
    return this as unknown as MatrixPostgresStore;
  }
}

function createBus() {
  const events: Array<{ sessionId: string; event: string; payload: Record<string, unknown> }> = [];
  const bus = {
    emit(sessionId: string, event: string, payload: Record<string, unknown>) {
      events.push({ sessionId, event, payload });
    },
  } as unknown as SSEEventBus;
  return { bus, events };
}

function opencodeMessage(_content: string, extra: Record<string, unknown> = {}) {
  return { engine: "opencode", ...extra };
}

function createBridgeFixture(options?: { mastraThreadId?: string | null }) {
  const store = new FakeTranscriptStore();
  const session = store.addSession({
    id: "sess-bridge-1",
    mastraThreadId:
      options?.mastraThreadId === undefined ? "thread-bridge-1" : options.mastraThreadId,
  });
  const memory = new FakeMemoryEngine();
  const { bus, events } = createBus();
  const bridge = new MemoryBridge(store.asStore(), bus, memory as unknown as MatrixMemoryEngine);
  return { store, session, memory, bus, events, bridge };
}

describe("MemoryBridge OpenCode incremental sync (P0-01)", () => {
  test("repeated Code -> Chat -> Code -> Chat creates exactly one persistent note", async () => {
    const { store, session, memory, bridge, events } = createBridgeFixture();
    // Marker needed so this message is recognized as a native OpenCode turn.
    store.append(session.id, {
      id: "msg-opencode-1",
      content: "Refactor the auth middleware",
      metadata: opencodeMessage("user"),
    });

    const first = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(first.writtenEntries).toBe(1);
    expect(memory.notes.size).toBe(1);

    const second = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(second.writtenEntries).toBe(0);
    const third = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(third.writtenEntries).toBe(0);
    const fourth = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(fourth.writtenEntries).toBe(0);

    expect(memory.notes.size).toBe(1);
    // Incremental sync must probe deterministic bridge IDs instead of loading
    // the whole Mastra thread on every mode switch.
    expect(memory.listThreadMessagesCalls).toBe(0);
    expect(memory.findThreadMessageIdsCalls.length).toBeGreaterThan(0);
    const stored = [...memory.notes.values()][0]!;
    expect(stored.id).toBe(bridgeMessageId("thread-bridge-1", session.id, "msg-opencode-1"));
    expect(stored.metadata).toMatchObject({
      matrixBridge: "opencode",
      sourceSessionId: session.id,
      sourceMessageId: "msg-opencode-1",
    });
    // entriesSynced remains the cross-mode context read count, writtenEntries the write count.
    const syncedEvent = events.find((event) => event.event === "memory.synced")!;
    expect(syncedEvent.payload.entriesSynced).toBe(1);
    expect(syncedEvent.payload.writtenEntries).toBe(1);
    expect(events.at(-1)!.payload.writtenEntries).toBe(0);
  });

  test("no new messages writes nothing; same text with a different message ID is a new source", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    store.append(session.id, {
      id: "msg-a",
      content: "identical text",
      metadata: opencodeMessage("user"),
    });
    await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(memory.notes.size).toBe(1);

    await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(memory.notes.size).toBe(1);

    store.append(session.id, {
      id: "msg-b",
      content: "identical text",
      metadata: opencodeMessage("user"),
    });
    const result = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(result.writtenEntries).toBe(1);
    expect(memory.notes.size).toBe(2);
    const sourceIds = [...memory.notes.values()].map((note) => note.metadata.sourceMessageId);
    expect(sourceIds.sort()).toEqual(["msg-a", "msg-b"]);
  });

  test("ordinary Mastra turns and ephemeral task delegations never write bridge notes", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    store.append(session.id, {
      id: "msg-mastra",
      content: "ordinary mastra code turn",
      metadata: { engine: "mastra" },
    });
    store.append(session.id, {
      id: "msg-delegated",
      content: "ephemeral opencode delegation",
      metadata: { engine: "opencode", delegationScope: "task" },
    });
    store.append(session.id, {
      id: "msg-delegated-only",
      content: "delegation marker without engine",
      metadata: { delegationScope: "task" },
    });

    const result = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(result.writtenEntries).toBe(0);
    expect(memory.notes.size).toBe(0);
    expect(memory.saveCalls).toHaveLength(0);
  });

  test("incremental sync finds new messages beyond the initial window and does not re-summarize A", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();

    // First sync window: latest 12 transcript rows, containing OpenCode message A.
    for (let i = 0; i < 11; i++) {
      store.append(session.id, {
        id: `old-chat-${i}`,
        content: `older chat ${i}`,
        mode: "chat",
        metadata: { engine: "mastra" },
      });
    }
    const a = store.append(session.id, {
      id: "msg-a",
      content: "source message A",
      metadata: opencodeMessage("user"),
    });

    const first = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(first.writtenEntries).toBe(1);
    expect([...memory.notes.values()].map((n) => n.metadata.sourceMessageId)).toEqual(["msg-a"]);

    // Append B, then > 12 newer chat messages so B sits outside the latest window.
    store.append(session.id, {
      id: "msg-b",
      content: "source message B",
      metadata: opencodeMessage("assistant"),
    });
    for (let i = 0; i < 20; i++) {
      store.append(session.id, {
        id: `new-chat-${i}`,
        content: `newer chat ${i}`,
        mode: "chat",
        metadata: { engine: "mastra" },
      });
    }

    const second = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(second.writtenEntries).toBe(1);
    expect(memory.saveCalls).toHaveLength(2);
    expect(memory.saveCalls[1]!.metadata?.sourceMessageId).toBe("msg-b");
    expect([...memory.notes.values()].map((n) => n.metadata.sourceMessageId).sort()).toEqual([
      "msg-a",
      "msg-b",
    ]);
    // A's stored content was not rewritten.
    expect(
      memory.saveCalls.filter((call) => call.metadata?.sourceMessageId === "msg-a"),
    ).toHaveLength(1);
    expect(a.id).toBe("msg-a");
  });

  test("first sync of a legacy long session limits scope to the recent window", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    for (let i = 0; i < 30; i++) {
      store.append(session.id, {
        id: `legacy-${i}`,
        content: `legacy opencode ${i}`,
        metadata: opencodeMessage(i % 2 === 0 ? "user" : "assistant"),
      });
    }

    const result = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(result.writtenEntries).toBe(12);
    expect(memory.notes.size).toBe(12);
    const ids = [...memory.notes.values()].map((n) => n.metadata.sourceMessageId);
    expect(ids).toContain("legacy-29");
    expect(ids).not.toContain("legacy-0");
  });

  test("concurrent reentry and process-restart retry converge on one record per source message", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    store.append(session.id, {
      id: "msg-concurrent",
      content: "concurrent source",
      metadata: opencodeMessage("user"),
    });
    memory.saveDelay = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
    };

    const [r1, r2] = await Promise.all([
      bridge.syncOnModeSwitch(session.id, "code", "chat"),
      bridge.syncOnModeSwitch(session.id, "code", "chat"),
    ]);
    expect(r1.writtenEntries + r2.writtenEntries).toBeGreaterThanOrEqual(1);
    expect(memory.notes.size).toBe(1);
    expect(memory.notes.has(bridgeMessageId("thread-bridge-1", session.id, "msg-concurrent"))).toBe(
      true,
    );

    // Simulate a fresh process / bridge instance.
    memory.saveDelay = undefined;
    const { bus } = createBus();
    const restarted = new MemoryBridge(
      store.asStore(),
      bus,
      memory as unknown as MatrixMemoryEngine,
    );
    const afterRestart = await restarted.syncOnModeSwitch(session.id, "code", "chat");
    expect(afterRestart.writtenEntries).toBe(0);
    expect(memory.notes.size).toBe(1);
  });

  test("write failure does not advance progress and retries only the failed suffix", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    store.append(session.id, {
      id: "msg-ok",
      content: "first source",
      metadata: opencodeMessage("user"),
    });
    store.append(session.id, {
      id: "msg-fail",
      content: "second source",
      metadata: opencodeMessage("assistant"),
    });
    store.append(session.id, {
      id: "msg-after",
      content: "third source",
      metadata: opencodeMessage("user"),
    });
    memory.failOnCall = (input) => Boolean(input.id) && memory.saveCalls.length >= 2;

    const failed = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(failed.writtenEntries).toBe(1);
    expect([...memory.notes.values()].map((n) => n.metadata.sourceMessageId)).toEqual(["msg-ok"]);

    memory.failOnCall = undefined;
    const retried = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(retried.writtenEntries).toBe(2);
    expect([...memory.notes.values()].map((n) => n.metadata.sourceMessageId).sort()).toEqual([
      "msg-after",
      "msg-fail",
      "msg-ok",
    ]);
    // msg-ok was not rewritten during retry.
    const okCalls = memory.saveCalls.filter((call) => call.metadata?.sourceMessageId === "msg-ok");
    expect(okCalls).toHaveLength(1);
  });

  test("first sync write failure rejects and persists initialization separately from written notes", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    store.append(session.id, {
      id: "msg-first-fail",
      content: "first sync cannot be persisted",
      metadata: opencodeMessage("user"),
    });
    memory.failOnCall = () => true;

    await expect(bridge.syncOnModeSwitch(session.id, "code", "chat")).rejects.toThrow(
      /failed to persist initial OpenCode context/,
    );
    expect(memory.notes.size).toBe(0);
    expect(memory.saveCalls.length).toBeGreaterThanOrEqual(1);

    const thread = memory.threads.get("thread-bridge-1");
    const state = thread?.metadata.matrixOpenCodeBridgeSync as
      | { version: number; initializedAt: string; boundary: { id: string } | null }
      | undefined;
    expect(state?.version).toBe(1);
    expect(typeof state?.initializedAt).toBe("string");
    expect(state?.boundary?.id).toBe("msg-first-fail");

    memory.failOnCall = undefined;
    const retried = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(retried.writtenEntries).toBe(1);
    expect(memory.notes.size).toBe(1);
    expect(memory.notes.has(bridgeMessageId("thread-bridge-1", session.id, "msg-first-fail"))).toBe(
      true,
    );
  });

  test("failed first-sync source is recovered after history grows beyond the initial window", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    for (let i = 0; i < 20; i++) {
      store.append(session.id, {
        id: `legacy-oc-${i}`,
        content: `legacy opencode ${i}`,
        metadata: opencodeMessage("user"),
      });
    }
    store.append(session.id, {
      id: "msg-first-fail",
      content: "failed but within the initial window",
      metadata: opencodeMessage("assistant"),
    });
    memory.failOnCall = () => true;

    await expect(bridge.syncOnModeSwitch(session.id, "code", "chat")).rejects.toThrow();
    expect(memory.notes.size).toBe(0);

    // Push the failed source far outside the latest 12 transcript rows.
    for (let i = 0; i < 30; i++) {
      store.append(session.id, {
        id: `new-chat-${i}`,
        content: `newer chat ${i}`,
        mode: "chat",
        metadata: { engine: "mastra" },
      });
    }

    memory.failOnCall = undefined;
    const retried = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(retried.writtenEntries).toBe(12);
    const sourceIds = [...memory.notes.values()].map((n) => n.metadata.sourceMessageId);
    expect(sourceIds).toContain("msg-first-fail");
    expect(sourceIds).toContain("legacy-oc-9");
    expect(sourceIds).not.toContain("legacy-oc-8");
    expect(sourceIds).not.toContain("legacy-oc-0");
  });

  test("process restart after first failure retries from the persisted boundary without duplicates", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    store.append(session.id, {
      id: "msg-restart-fail",
      content: "first attempt fails before restart",
      metadata: opencodeMessage("user"),
    });
    memory.failOnCall = () => true;
    await expect(bridge.syncOnModeSwitch(session.id, "code", "chat")).rejects.toThrow();

    // Fresh bridge instance with the same persisted Mastra storage; meanwhile
    // newer transcript rows arrive so the failed row is outside the window.
    for (let i = 0; i < 20; i++) {
      store.append(session.id, {
        id: `post-restart-chat-${i}`,
        content: `chat after failure ${i}`,
        mode: "chat",
        metadata: { engine: "mastra" },
      });
    }
    memory.failOnCall = undefined;
    const restarted = new MemoryBridge(
      store.asStore(),
      createBus().bus,
      memory as unknown as MatrixMemoryEngine,
    );

    const retried = await restarted.syncOnModeSwitch(session.id, "code", "chat");
    expect(retried.writtenEntries).toBe(1);
    expect(memory.notes.size).toBe(1);
    expect(
      memory.notes.has(bridgeMessageId("thread-bridge-1", session.id, "msg-restart-fail")),
    ).toBe(true);

    const repeated = await restarted.syncOnModeSwitch(session.id, "code", "chat");
    expect(repeated.writtenEntries).toBe(0);
    expect(memory.notes.size).toBe(1);
  });

  test("transcript rewind and resend drops rewound bridge notes while preserving user facts", async () => {
    const { store, session, memory, bridge } = createBridgeFixture();
    await memory.saveContextNote({
      threadId: "thread-bridge-1",
      id: "user-long-term-fact",
      content: "User prefers concise Chinese answers",
      kind: "fact",
      sourceMode: "chat",
    });
    store.append(session.id, {
      id: "msg-kept",
      content: "kept source",
      metadata: opencodeMessage("user"),
    });
    const rewound = store.append(session.id, {
      id: "msg-rewound",
      content: "rewound source",
      metadata: opencodeMessage("assistant"),
    });
    await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(memory.notes.size).toBe(3);

    // Truncate removes the second transcript row and prunes its bridge note,
    // then the user resends new content with a new source ID.
    store.truncate(session.id, 1);
    const pruned = await bridge.removeBridgedOpenCodeMemories(session.id, [rewound]);
    expect(pruned).toBe(1);
    expect(memory.deleteCalls).toEqual([
      [bridgeMessageId("thread-bridge-1", session.id, "msg-rewound")],
    ]);
    store.append(session.id, {
      id: "msg-resent",
      content: "rewound source",
      metadata: opencodeMessage("assistant"),
    });
    const result = await bridge.syncOnModeSwitch(session.id, "code", "chat");
    expect(result.writtenEntries).toBe(1);
    expect(memory.notes.size).toBe(3);
    expect(memory.notes.has("user-long-term-fact")).toBe(true);
    const bridgeSourceIds = [...memory.notes.values()]
      .filter((note) => note.metadata.matrixBridge === "opencode")
      .map((note) => note.metadata.sourceMessageId)
      .sort();
    expect(bridgeSourceIds).toEqual(["msg-kept", "msg-resent"]);
  });

  test("sessions without mastraThreadId bridge into session.id and core route syncMemory=false skips writes", async () => {
    const { store, session, memory, bridge } = createBridgeFixture({ mastraThreadId: null });
    store.append(session.id, {
      id: "msg-legacy-thread",
      content: "no custom thread id",
      metadata: opencodeMessage("user"),
    });
    await bridge.syncOnModeSwitch(session.id, "code", "chat");
    const stored = [...memory.notes.values()][0]!;
    expect(stored.threadId).toBe(session.id);
    expect(stored.id).toBe(bridgeMessageId(session.id, session.id, "msg-legacy-thread"));

    // Route-level syncMemory=false must not invoke the bridge.
    memory.notes.clear();
    memory.saveCalls.length = 0;
    const routeStore = {
      getSession: async () => ({ ...session, mode: "code" as const }),
      updateSessionMode: async (_id: string, mode: "chat" | "code") => ({ ...session, mode }),
    } as unknown as MatrixPostgresStore;
    let bridgeCalls = 0;
    const routeBridge = {
      syncOnModeSwitch: async () => {
        bridgeCalls += 1;
        return { bridgedContext: "", entriesSynced: 0, writtenEntries: 0 };
      },
    } as unknown as MemoryBridge;
    const { bus } = createBus();
    const app = new Hono();
    registerSessionRoutes(app, "/api/test", {
      config: { OPENCODE_ENABLED: true } as never,
      store: routeStore,
      memoryEngine: memory as unknown as MatrixMemoryEngine,
      modelRouter: {
        normalizeTier: () => "local",
      } as never,
      bus,
      opencodeEngine: {} as never,
      memoryBridge: routeBridge,
      approvalGate: {} as never,
      turns: {
        runExclusive: async (_id: string, fn: () => Promise<unknown>) => ({ value: await fn() }),
        hasPendingTurns: () => false,
        isStopping: () => false,
      } as never,
      discardPartialOnStop: new Set<string>(),
      workspace: { resolveSessionWorkspace: () => null } as never,
    });

    const response = await app.request("/api/test/sessions/sess-bridge-1/mode", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "chat", syncMemory: false }),
    });
    expect(response.status).toBe(200);
    expect(bridgeCalls).toBe(0);
    expect(memory.saveCalls).toHaveLength(0);
  });

  test("deterministic IDs isolate target threads, source sessions and source messages", () => {
    const a = bridgeMessageId("thread-a", "session-1", "message-1");
    const b = bridgeMessageId("thread-b", "session-1", "message-1");
    const c = bridgeMessageId("thread-a", "session-2", "message-1");
    const d = bridgeMessageId("thread-a", "session-1", "message-2");
    expect(new Set([a, b, c, d]).size).toBe(4);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});

describe("MemoryBridge thread-scoped context (P0-02)", () => {
  function createTwoProjectFixture() {
    const store = new FakeTranscriptStore();
    const now = new Date(0).toISOString();
    const sessionA = store.addSession({
      id: "session-a",
      title: "Project A",
      workspacePath: "/tmp/project-a",
      mastraThreadId: "thread-a",
    });
    const sessionB = store.addSession({
      id: "session-b",
      title: "Project B",
      workspacePath: "/tmp/project-b",
      mastraThreadId: "thread-b",
    });
    expect(sessionA.mastraThreadId).not.toBe(sessionA.id);
    const memory = new FakeMemoryEngine();
    const { bus } = createBus();
    const bridge = new MemoryBridge(store.asStore(), bus, memory as unknown as MatrixMemoryEngine);
    return { store, sessionA, sessionB, memory, bridge, now };
  }

  test("A reads its own older note while B's newer project markers stay out of A's context", async () => {
    const { sessionA, sessionB, memory, bridge, store } = createTwoProjectFixture();
    await memory.saveContextNote({
      threadId: "thread-a",
      id: "note-a",
      content: "MARKER_PROJECT_A older chat decision",
      kind: "fact",
      sourceMode: "chat",
    });
    // B writes far beyond the resource-level recent query window (limit * 4).
    for (let i = 0; i < 60; i++) {
      await memory.saveContextNote({
        threadId: "thread-b",
        id: `note-b-${i}`,
        content: `MARKER_PROJECT_B chat ${i}`,
        kind: "fact",
        sourceMode: "chat",
      });
    }
    await memory.saveContextNote({
      threadId: "thread-b",
      id: "note-b-code",
      content: "MARKER_PROJECT_B code note",
      kind: "code_context",
      sourceMode: "code",
    });

    memory.workingMemory = null;
    const contextA = await bridge.getPromptContext(sessionA.id, "code");
    expect(contextA).toContain("MARKER_PROJECT_A");
    expect(contextA).not.toContain("MARKER_PROJECT_B");
    expect(memory.resourceReadCalls).toBe(0);
    expect(memory.threadReadCalls).toContain("thread-a");

    const switchA = await bridge.syncOnModeSwitch(sessionA.id, "code", "chat");
    expect(switchA.bridgedContext).not.toContain("MARKER_PROJECT_B");
    expect(memory.resourceReadCalls).toBe(0);

    const contextB = await bridge.getPromptContext(sessionB.id, "code");
    expect(contextB).not.toContain("MARKER_PROJECT_A");
    expect(contextB).toContain("MARKER_PROJECT_B");
    expect(store.sessions.size).toBe(2);
  });

  test("OpenCode prompt files carry A's context and never B's project marker", async () => {
    const { sessionA, memory, bridge } = createTwoProjectFixture();
    await memory.saveContextNote({
      threadId: "thread-a",
      content: "MARKER_PROJECT_A context supplied to OpenCode",
      kind: "fact",
      sourceMode: "chat",
    });
    await memory.saveContextNote({
      threadId: "thread-b",
      content: "MARKER_PROJECT_B must not leak",
      kind: "fact",
      sourceMode: "chat",
    });
    memory.workingMemory = null;
    const engine = new OpenCodeV2Engine({
      config: loadCoreConfig({ OPENCODE_BASE_URL: undefined } as never),
      memoryBridge: bridge,
    } as never);
    const files = await (
      engine as unknown as {
        buildContextPromptFiles: (
          session: Session,
          context?: { activeFilePath?: string },
        ) => Promise<Array<{ uri: string; name: string }>>;
      }
    ).buildContextPromptFiles(sessionA, { activeFilePath: "src/a.ts" });
    expect(files.length).toBe(1);
    const encoded = files[0]!.uri.split(",")[1]!;
    const content = Buffer.from(encoded, "base64").toString("utf8");
    expect(content).toContain("MARKER_PROJECT_A");
    expect(content).toContain("src/a.ts");
    expect(content).not.toContain("MARKER_PROJECT_B");
  });

  test("empty thread, legacy session fallback and native thread-read failure fail closed", async () => {
    const { sessionA, sessionB, memory, bridge, store } = createTwoProjectFixture();
    await memory.saveContextNote({
      threadId: "thread-b",
      content: "MARKER_PROJECT_B global-looking note",
      kind: "fact",
      sourceMode: "chat",
    });

    memory.workingMemory = null;
    expect(await bridge.getPromptContext("empty-session", "code")).toBe("");

    // Legacy session without mastraThreadId resolves to session.id.
    const legacy = store.addSession({ id: "legacy-a", mastraThreadId: null });
    await memory.saveContextNote({
      threadId: "legacy-a",
      content: "MARKER_LEGACY_A",
      kind: "fact",
      sourceMode: "chat",
    });
    expect(await bridge.getPromptContext(legacy.id, "code")).toContain("MARKER_LEGACY_A");
    expect(await bridge.getPromptContext(legacy.id, "code")).not.toContain("MARKER_PROJECT_B");

    // Native per-thread read failure must not fall back to resource history.
    memory.failThreadReads = true;
    memory.resourceReadCalls = 0;
    expect(await bridge.getPromptContext(sessionA.id, "code")).toBe("");
    expect(memory.resourceReadCalls).toBe(0);
    expect(await bridge.getPromptContext(sessionB.id, "code")).toBe("");
    expect(memory.resourceReadCalls).toBe(0);
  });

  test("same session workspace switch keeps thread isolation and documents resource-scoped working memory", async () => {
    const { store, sessionA, memory, bridge } = createTwoProjectFixture();
    await memory.saveContextNote({
      threadId: "thread-a",
      content: "MARKER_PROJECT_A workspace note",
      kind: "fact",
      sourceMode: "chat",
    });
    await memory.saveContextNote({
      threadId: "thread-b",
      content: "MARKER_PROJECT_B workspace note",
      kind: "fact",
      sourceMode: "chat",
    });
    const switched = { ...sessionA, workspacePath: "/tmp/project-a-v2" };
    store.sessions.set(sessionA.id, switched);

    // Working Memory is intentionally resource-scoped shared user preferences.
    memory.workingMemory = "# User Profile\n- Name: Roger";
    const context = await bridge.getPromptContext(sessionA.id, "code");
    expect(context).toContain("MARKER_PROJECT_A");
    expect(context).not.toContain("MARKER_PROJECT_B");
    expect(context).toContain("[Mastra Working Memory]");
    expect(context).toContain("Roger");
  });
});

const BRIDGE_PG_URL = process.env.OMNI_PG_INTEGRATION_URL?.trim() ?? "";
describe.skipIf(!BRIDGE_PG_URL)("MemoryBridge against isolated PostgreSQL (integration)", () => {
  test("repeated switches persist exactly one Mastra record per source message", async () => {
    const { MatrixMemoryEngine, createMatrixMastraStorage } = await import(
      "../src/mastra/memory/mastra-memory.ts"
    );
    const { createMatrixPgVector } = await import("../src/mastra/memory/mastra-memory.ts");
    const pool = new Pool({ connectionString: BRIDGE_PG_URL, max: 4 });
    const config = loadCoreConfig({
      DATABASE_URL: BRIDGE_PG_URL,
      EMBEDDING_BASE_URL: "http://127.0.0.1:9",
      EMBEDDING_API_KEY: "",
      MEMORY_RESOURCE_ID: `memory-bridge-pg-${crypto.randomUUID().slice(0, 8)}`,
      MEMORY_OBSERVATIONAL_ENABLED: "false",
    });
    const embedder = new EmbeddingProvider({ EMBEDDING_BASE_URL: "", EMBEDDING_API_KEY: "" });
    const storage = createMatrixMastraStorage(config, pool);
    const vector = createMatrixPgVector(config);
    const memoryEngine = new MatrixMemoryEngine({
      config,
      embedder,
      pool,
      storage,
      vector,
    });
    const threadId = `bridge-thread-${crypto.randomUUID().slice(0, 8)}`;
    const transcript = new FakeTranscriptStore();
    const session = transcript.addSession({
      id: `bridge-session-${threadId}`,
      mastraThreadId: threadId,
    });
    transcript.append(session.id, {
      id: "pg-source-1",
      content: "Persisted once in PostgreSQL",
      metadata: opencodeMessage("user"),
    });
    const { bus } = createBus();
    const bridge = new MemoryBridge(transcript.asStore(), bus, memoryEngine);
    try {
      expect((await bridge.syncOnModeSwitch(session.id, "code", "chat")).writtenEntries).toBe(1);
      expect((await bridge.syncOnModeSwitch(session.id, "code", "chat")).writtenEntries).toBe(0);
      const rows = await memoryEngine.listThreadMessages(threadId);
      const bridged = rows.filter((row) => row.metadata.matrixBridge === "opencode");
      expect(bridged).toHaveLength(1);
      expect(bridged[0]!.content).toContain("Persisted once in PostgreSQL");
      const { rows: counts } = await pool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM "mastra_messages"
         WHERE thread_id = $1 AND content::text LIKE '%Persisted once in PostgreSQL%'`,
        [threadId],
      );
      expect(Number(counts[0]!.count)).toBe(1);
      await memoryEngine.memory.deleteThread(threadId).catch(() => {});
    } finally {
      await memoryEngine.close().catch(() => {});
      await pool.end();
    }
  }, 60_000);
});
