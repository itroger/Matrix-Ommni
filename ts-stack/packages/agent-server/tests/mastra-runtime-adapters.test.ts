import { describe, expect, it } from "bun:test";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { TurnDeadline } from "../src/engines/turn-deadline.ts";
import {
  MastraTurnStreamAdapter,
  MatrixToolPartEmitter,
} from "../src/mastra/adapters/stream-adapter.ts";
import {
  createTurnRequestContext,
  createTypedRequestContext,
} from "../src/mastra/context/turn-context.ts";
import type { MatrixMCPHub } from "../src/mastra/mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../src/mastra/memory/mastra-memory.ts";
import { persistAndCompleteOpenCodeMessage } from "../src/opencode/execution/persist-turn.ts";
import { MemoryBridge } from "../src/opencode/session/memory-bridge.ts";

describe("Mastra runtime adapters (Phase 2)", () => {
  it("createTypedRequestContext populates only defined keys", () => {
    const ctx = createTypedRequestContext<{ a: string; b?: number }>({
      a: "hello",
      b: undefined,
    });
    expect(ctx.get("a")).toBe("hello");
    expect(ctx.get("b")).toBeUndefined();
  });

  it("createTurnRequestContext binds session, codeWorkspace, and PUP flags", () => {
    const fakeWorkspace = { getBasePath: () => "/tmp/repo" } as any;
    const resolved = {
      model: {} as any,
      modelId: "test-model",
      provider: "mlx",
      isLocal: true,
    } as any;

    const normalCtx = createTurnRequestContext({
      sessionId: "sess-1",
      modelTier: "local",
      resolved,
      instructions: "hi",
      pupAutoImage: false,
      enableTools: true,
      codeWorkspace: fakeWorkspace,
    });
    expect(normalCtx.get("sessionId")).toBe("sess-1");
    expect(normalCtx.get("codeWorkspace")).toBe(fakeWorkspace);
    expect(normalCtx.get("enableTools")).toBe(true);

    const pupCtx = createTurnRequestContext({
      sessionId: "sess-2",
      modelTier: "local",
      resolved,
      instructions: "caption",
      pupAutoImage: true,
      enableTools: false,
    });
    expect(pupCtx.get("pupAutoImage")).toBe(true);
    expect(pupCtx.get("enableTools")).toBe(false);
    expect(pupCtx.get("codeWorkspace")).toBeUndefined();
  });

  it("keeps the prefill budget through empty chunks on each step, then restores idle timeout", async () => {
    const bus = new SSEEventBus();
    const deadline = new TurnDeadline(25);
    const adapter = new MastraTurnStreamAdapter({
      sessionId: "code-session",
      assistantMessageId: "code-message",
      pupAutoImage: false,
      bus,
      toolEmitter: new MatrixToolPartEmitter(bus),
      mcpHub: {} as MatrixMCPHub,
      memoryEngine: {} as MatrixMemoryEngine,
      deadline,
      firstTokenTimeoutMs: 1000,
    });
    const wait = () => new Promise<void>((resolve) => setTimeout(resolve, 60));
    // Simulate waiting for agent.stream() before consumePass gets a stream.
    await wait();
    expect(deadline.aborted).toBe(false);
    async function* chunks() {
      for (const type of ["reasoning-delta", "text-delta"]) {
        yield { type: "step-start", payload: {} };
        yield { type: "text-delta", payload: { text: "" } };
        yield { type: "text-start", payload: {} };
        await wait();
        yield { type, payload: { text: "ok" } };
      }
    }
    await adapter.consumePass(chunks());
    expect(deadline.aborted).toBe(false);
    expect(adapter.fullText).toBe("ok");
    expect(adapter.fullReasoning).toBe("ok");
    await wait();
    expect(deadline.aborted).toBe(true);
    deadline.dispose();
  });

  for (const stopped of [false, true]) {
    it(`handles a silently closed Mastra stream after ${stopped ? "user stop" : "idle timeout"}`, async () => {
      const bus = new SSEEventBus();
      const controller = new AbortController();
      const deadline = new TurnDeadline(10, controller.signal);
      const adapter = new MastraTurnStreamAdapter({
        sessionId: "timeout-session",
        assistantMessageId: "timeout-message",
        pupAutoImage: false,
        bus,
        toolEmitter: new MatrixToolPartEmitter(bus),
        mcpHub: {} as MatrixMCPHub,
        memoryEngine: {} as MatrixMemoryEngine,
        deadline,
        signal: controller.signal,
      });
      async function* chunks() {
        yield { type: "step-start", payload: {} };
        if (stopped) controller.abort();
        else
          await new Promise<void>((resolve) => {
            deadline.signal.addEventListener("abort", () => resolve(), { once: true });
          });
      }
      await adapter.consumePass(chunks());
      adapter.finalizeParts();
      deadline.dispose();
      if (stopped) expect(adapter.streamError).toBeNull();
      else {
        expect(adapter.streamError).toBeInstanceOf(Error);
        expect((adapter.streamError as Error).cause).toBe(deadline.signal.reason);
      }
    });
  }

  it("MastraTurnStreamAdapter translates chunks to SSE parts and collects approvals", async () => {
    const bus = new SSEEventBus();
    const toolEmitter = new MatrixToolPartEmitter(bus);
    const deadline = new TurnDeadline(30_000);
    const sessionId = "sess-stream";
    const assistantMessageId = "msg-1";

    bus.emit(sessionId, "message.started", {
      mode: "chat",
      messageId: assistantMessageId,
      engine: "mastra",
      modelId: "test-model",
    });

    const adapter = new MastraTurnStreamAdapter({
      sessionId,
      assistantMessageId,
      pupAutoImage: false,
      bus,
      toolEmitter,
      mcpHub: { resolveToolName: (n: string) => n } as any,
      memoryEngine: {} as any,
      deadline,
    });

    async function* chunks() {
      yield { type: "step-start", payload: {} };
      yield { type: "reasoning-delta", payload: { text: "think..." } };
      yield { type: "text-delta", payload: { text: "Hello " } };
      yield { type: "text-delta", payload: { text: "<|DS" } };
      yield { type: "text-delta", payload: { text: "ML|calls>private</|DSML|calls>" } };
      yield { type: "text-delta", payload: { text: "world" } };
      yield {
        type: "tool-call",
        payload: { toolCallId: "tc-1", toolName: "memory.recall", args: { query: "hi" } },
      };
      yield {
        type: "tool-result",
        payload: { toolCallId: "tc-1", toolName: "memory.recall", result: { ok: true } },
      };
      yield {
        type: "tool-call-approval",
        payload: {
          runId: "run-1",
          toolCallId: "tc-2",
          toolName: "project_edit",
          args: { path: "a.ts" },
        },
      };
      yield { type: "finish", payload: { stepResult: { reason: "stop" } } };
    }

    const approvals = await adapter.consumePass(chunks());
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toEqual({
      runId: "run-1",
      toolCallId: "tc-2",
      toolName: "project_edit",
      args: { path: "a.ts" },
    });

    adapter.recordApprovalDenied(approvals[0]!, "Rejected by user");
    adapter.finalizeParts();
    deadline.dispose();

    expect(adapter.fullText).toBe("Hello world");
    expect(adapter.fullReasoning).toBe("think...");
    expect(adapter.stepCount).toBe(1);
    expect(adapter.finishReason).toBe("stop");

    const snap = bus.getActiveStream(sessionId);
    expect(snap?.content).toBe("Hello world");
    expect(snap?.reasoning).toBe("think...");
    expect(snap?.tools).toHaveLength(2);
    expect(snap?.tools[0]?.status).toBe("success");
    expect(snap?.tools[1]?.status).toBe("error");
  });

  it("emits message.status across tool execution and the next inference round", async () => {
    const bus = new SSEEventBus();
    const toolEmitter = new MatrixToolPartEmitter(bus);
    const deadline = new TurnDeadline(30_000);
    const sessionId = "sess-status";
    const assistantMessageId = "msg-status";

    bus.emit(sessionId, "message.started", {
      mode: "chat",
      messageId: assistantMessageId,
      engine: "mastra",
      modelId: "test-model",
    });

    const statuses: Array<{ phase: string; toolName?: string; toolCallId?: string }> = [];
    bus.subscribe(sessionId, (event) => {
      if (event.type === "message.status") statuses.push(event.payload);
    });

    const adapter = new MastraTurnStreamAdapter({
      sessionId,
      assistantMessageId,
      pupAutoImage: false,
      bus,
      toolEmitter,
      mcpHub: { resolveToolName: (n: string) => n } as any,
      memoryEngine: {} as any,
      deadline,
    });

    async function* chunks() {
      yield { type: "step-start", payload: {} };
      yield {
        type: "tool-call",
        payload: { toolCallId: "tc-1", toolName: "network_collaborate", args: { task: "x" } },
      };
      yield {
        type: "tool-call",
        payload: { toolCallId: "tc-2", toolName: "read_file", args: {} },
      };
      yield {
        type: "tool-result",
        payload: { toolCallId: "tc-2", toolName: "read_file", result: "done" },
      };
      expect(bus.getActiveStream(sessionId)).toMatchObject({
        phase: "tool_running",
        activeToolCallId: "tc-1",
      });
      yield {
        type: "tool-result",
        payload: { toolCallId: "tc-1", toolName: "network_collaborate", result: { ok: true } },
      };
      expect(bus.getActiveStream(sessionId)?.phase).toBe("thinking");
      yield { type: "step-start", payload: {} };
      yield { type: "text-delta", payload: { text: "final" } };
    }

    await adapter.consumePass(chunks());
    deadline.dispose();

    expect(statuses.map((s) => s.phase)).toEqual([
      "thinking",
      "tool_running",
      "tool_running",
      "tool_running",
      "thinking",
      "answering",
    ]);
    expect(statuses[1]).toMatchObject({
      toolName: "network_collaborate",
      toolCallId: "tc-1",
    });
    const snap = bus.getActiveStream(sessionId);
    expect(snap?.phase).toBe("answering");
    expect(snap?.activeToolName).toBeUndefined();
  });

  it("MastraTurnStreamAdapter exposes PUP auto-image captions emitted on the reasoning channel", async () => {
    const bus = new SSEEventBus();
    const toolEmitter = new MatrixToolPartEmitter(bus);
    const deadline = new TurnDeadline(30_000);
    const sessionId = "sess-pup";
    const assistantMessageId = "msg-pup";

    const adapter = new MastraTurnStreamAdapter({
      sessionId,
      assistantMessageId,
      pupAutoImage: true,
      bus,
      toolEmitter,
      mcpHub: { resolveToolName: (n: string) => n } as any,
      memoryEngine: {} as any,
      deadline,
    });

    async function* chunks() {
      yield { type: "step-start", payload: {} };
      yield { type: "reasoning-delta", payload: { text: " walnut study caption" } };
      yield { type: "finish", payload: { stepResult: { reason: "stop" } } };
    }

    await adapter.consumePass(chunks());
    adapter.finalizeParts();
    deadline.dispose();

    expect(adapter.fullText).toBe("");
    expect(adapter.fullReasoning).toBe(" walnut study caption");
    expect(adapter.autoImageCaption).toBe("walnut study caption");
    // PUP's internal caption must stay out of the live transcript.
    expect(bus.getActiveStream(sessionId)?.reasoning).toBeUndefined();
  });

  it("MemoryBridge.syncOnModeSwitch skips Mastra-managed code turns and only distills external OpenCode turns", async () => {
    const savedNotes: any[] = [];
    const bus = new SSEEventBus();
    const memoryEngine = {
      saveContextNote: async (note: any) => {
        savedNotes.push(note);
        return { id: note.id ?? "note-1" };
      },
      listThreadMessages: async () => [],
      findThreadMessageIds: async () => new Set<string>(),
      listThreadRecentMessages: async () => [],
      listRecentMessages: async () => [],
      memory: { getWorkingMemory: async () => null },
      resourceId: "test-resource",
    } as any;

    // Case 1: Only Mastra-managed code messages -> should NOT duplicate into @mastra/memory
    const storeMastraOnly = {
      listMessages: async () => [
        {
          id: "m1",
          role: "user",
          mode: "code",
          content: "fix bug",
          metadata: { engine: "mastra" },
        },
        {
          id: "m2",
          role: "assistant",
          mode: "code",
          content: "fixed",
          metadata: { engine: "mastra" },
        },
      ],
    } as any;
    const bridge1 = new MemoryBridge(storeMastraOnly, bus, memoryEngine);
    await bridge1.syncOnModeSwitch("sess-m", "code", "chat");
    expect(savedNotes).toHaveLength(0);

    // Case 2: External OpenCode native command message -> should distill into @mastra/memory
    const storeWithOpenCode = {
      listMessages: async () => [
        {
          id: "oc1",
          role: "user",
          mode: "code",
          content: "/review src",
          metadata: { opencodeCommand: { name: "review" } },
        },
        {
          id: "oc2",
          role: "user",
          mode: "code",
          content: "/skill check",
          metadata: { opencodeSkill: { id: "check" } },
        },
        {
          id: "oc3",
          role: "assistant",
          mode: "code",
          content: "ran /review",
          metadata: { engine: "opencode" },
        },
        {
          id: "oc4",
          role: "assistant",
          mode: "code",
          content: "mastra reply",
          metadata: { engine: "mastra" },
        },
      ],
    } as any;
    const bridge2 = new MemoryBridge(storeWithOpenCode, bus, memoryEngine);
    const result = await bridge2.syncOnModeSwitch("sess-oc", "code", "chat");
    expect(result.writtenEntries).toBe(3);
    expect(savedNotes).toHaveLength(3);
    const combined = savedNotes.map((note) => note.content).join("\n");
    expect(combined).toContain("/review src");
    expect(combined).toContain("/skill check");
    expect(combined).toContain("ran /review");
    expect(combined).not.toContain("mastra reply");
  });

  it("persistAndCompleteOpenCodeMessage persists and broadcasts via the unified finalizer", async () => {
    const bus = new SSEEventBus();
    const persisted: Array<Record<string, unknown>> = [];
    const emitted: Array<{ type: string; payload: unknown }> = [];
    const unsubscribe = bus.subscribe("sess-oc-final", (ev) => {
      emitted.push({ type: ev.type, payload: ev.payload });
    });

    bus.emit("sess-oc-final", "message.started", {
      messageId: "msg-oc-1",
      engine: "opencode",
      modelId: "deepseek/chat",
    });

    const store = {
      appendMessage: async (row: Record<string, unknown>) => {
        persisted.push(row);
      },
    } as any;

    await persistAndCompleteOpenCodeMessage({
      store,
      bus,
      session: {
        id: "sess-oc-final",
        mode: "code",
        title: "OC",
        workspacePath: "/tmp/ws",
        mastraThreadId: null,
        opencodeSessionId: "ses_1",
        modelTier: "cloud-fast",
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      },
      platform: "cli",
      assistantMessageId: "msg-oc-1",
      workspacePath: "/tmp/ws",
      modelId: "deepseek/chat",
      opencodeVersion: "2.1.0",
      extraMetadata: { opencodeCommand: { name: "review", text: "" } },
      result: {
        text: "Review passed.",
        reasoning: "checked diff",
        parts: [],
        authoritative: true,
        finish: "stop",
        interrupted: false,
        usage: { promptTokens: 10, completionTokens: 5 },
      },
    });
    unsubscribe();

    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      sessionId: "sess-oc-final",
      role: "assistant",
      mode: "code",
      content: "Review passed.",
      metadata: {
        engine: "opencode",
        turnId: "msg-oc-1",
        executionScope: "persistent",
        modelId: "deepseek/chat",
        opencodeServerUsed: true,
        opencodeVersion: "2.1.0",
        opencodeCommand: { name: "review", text: "" },
        finish: "stop",
        partsVersion: 1,
      },
    });
    const completed = emitted.find((e) => e.type === "message.completed");
    expect(completed?.payload).toMatchObject({
      messageId: "msg-oc-1",
      engine: "opencode",
      modelId: "deepseek/chat",
      content: "Review passed.",
      finish: "stop",
      reasoning: "checked diff",
    });
  });

  it("emits a question card when a resumed round only surfaces tool-call-suspended", async () => {
    const bus = new SSEEventBus();
    const sessionId = "sess-question-resume";
    const messageId = "msg-question-resume";
    const started: Array<Record<string, unknown>> = [];
    bus.subscribe(sessionId, (event) => {
      if (event.type === "message.part.started") started.push(event.payload.part as any);
    });
    const deadline = new TurnDeadline(30_000);
    const adapter = new MastraTurnStreamAdapter({
      sessionId,
      assistantMessageId: messageId,
      pupAutoImage: false,
      bus,
      toolEmitter: new MatrixToolPartEmitter(bus),
      mcpHub: {} as MatrixMCPHub,
      memoryEngine: {} as MatrixMemoryEngine,
      deadline,
    });
    async function* resumedChunks() {
      yield {
        type: "tool-call-resumed",
        runId: "run-1",
        payload: { toolCallId: "prev", toolName: "ask_user", kind: "suspension" },
      };
      yield {
        type: "tool-call-suspended",
        runId: "run-1",
        payload: {
          toolCallId: "tc-next",
          toolName: "ask_user",
          suspendPayload: {
            question: "第二轮的问题？",
            options: [{ label: "A" }, { label: "B" }],
            selectionMode: "single_select",
          },
        },
      };
    }
    const pauses = await adapter.consumePass(resumedChunks());
    adapter.finalizeParts();
    deadline.dispose();

    expect(pauses).toHaveLength(1);
    expect(started).toContainEqual(
      expect.objectContaining({
        toolName: "question",
        args: {
          questions: [
            expect.objectContaining({
              question: "第二轮的问题？",
              selectionMode: "single_select",
              multiple: false,
            }),
          ],
        },
      }),
    );
  });
});
