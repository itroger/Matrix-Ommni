import assert from "node:assert/strict";
import { OmniClient } from "@matrix-agent/client-sdk";
import type { OmniSSEEvent, Session } from "@matrix-agent/shared-types";
import { testRender } from "@opentui/solid";
import { App } from "../src/App.tsx";
import { parseCliArgs } from "../src/cli-args.ts";

async function runSmokeTest() {
  const encoder = new TextEncoder();
  let sseController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let seq = 0;

  const pushEvent = (
    event: Omit<OmniSSEEvent, "eventId" | "timestamp"> & { type: OmniSSEEvent["type"] },
  ) => {
    seq += 1;
    const envelope = {
      ...event,
      eventId: `evt-${seq}`,
      timestamp: new Date().toISOString(),
    };
    sseController?.enqueue(
      encoder.encode(
        `id: ${envelope.eventId}\nevent: ${envelope.type}\ndata: ${JSON.stringify(envelope)}\n\n`,
      ),
    );
  };

  const now = new Date().toISOString();
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const approvalId = "22222222-2222-4222-8222-222222222222";
  let approvedDecision: string | null = null;
  let aborted = false;

  const sessionObj: Session = {
    id: sessionId,
    mode: "chat",
    title: "Implement OpenTUI CLI",
    workspacePath: "/tmp/matrix-agent-smoke-workspace",
    mastraThreadId: "mastra-001",
    opencodeSessionId: "opencode-001",
    modelTier: "local",
    createdAt: now,
    updatedAt: now,
  };

  const mockFetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url);
    const method = init?.method?.toUpperCase() || "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

    if (u.pathname === "/api/mastra/matrix/events" || u.pathname.endsWith("/events")) {
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          sseController = ctrl;
          pushEvent({
            sessionId: "global",
            type: "heartbeat",
            payload: { activeConnections: 1 },
          } as never);
          init?.signal?.addEventListener(
            "abort",
            () => {
              try {
                ctrl.close();
              } catch {}
            },
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }

    const json = (data: unknown, status = 200) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (u.pathname === "/health") {
      return json({
        status: "ok",
        timestamp: now,
        services: {
          postgres: { ok: true },
          mlxLocal: { ok: true, latencyMs: 12 },
          mlxQueue: { running: false, activeLabel: null, pendingCount: 0, completedCount: 3 },
          sseConnections: 1,
          mcpToolsCount: 4,
        },
      });
    }

    if (u.pathname === "/api/mastra/matrix/capabilities/commands")
      return json({ commands: [{ name: "review" }] });
    if (u.pathname === "/api/mastra/matrix/capabilities/skills") return json({ skills: [] });
    if (u.pathname === "/api/mastra/matrix/capabilities/references")
      return json({ references: [] });
    if (u.pathname === "/api/mastra/matrix/chat/workspace/skills") return json({ skills: [] });

    if (u.pathname === "/api/mastra/matrix/opencode/mcp") {
      return json({
        servers: [{ name: "opencode-git", title: "opencode-git", status: "connected" }],
      });
    }

    if (u.pathname === "/api/mastra/matrix/mcp/tools") {
      return json({
        tools: [
          {
            name: "apple.notes.list",
            serverId: "builtin-apple",
            description: "List notes",
            riskLevel: "low",
            inputSchema: {},
          },
          {
            name: "apple.calendar.today",
            serverId: "builtin-apple",
            description: "Today calendar",
            riskLevel: "low",
            inputSchema: {},
          },
          {
            name: "apple.notes.create",
            serverId: "builtin-apple",
            description: "Create note",
            riskLevel: "medium",
            inputSchema: {},
          },
          {
            name: "git.log",
            serverId: "builtin-git",
            description: "Git status",
            riskLevel: "low",
            inputSchema: {},
          },
        ],
      });
    }

    if (u.pathname === "/api/mastra/matrix/approvals/pending") {
      return json({ approvals: [] });
    }

    if (u.pathname === "/api/mastra/matrix/sessions" && method === "GET") {
      return json({ sessions: [sessionObj] });
    }

    if (u.pathname === "/api/mastra/matrix/sessions" && method === "POST") {
      sessionObj.mode = body?.mode ?? "chat";
      sessionObj.title = body?.title ?? sessionObj.title;
      return json({ session: sessionObj }, 201);
    }

    if (u.pathname === `/api/mastra/matrix/sessions/${sessionId}/mode` && method === "PATCH") {
      const from = sessionObj.mode;
      sessionObj.mode = body?.mode ?? "code";
      setTimeout(() => {
        pushEvent({
          sessionId,
          type: "mode.switched",
          payload: { from, to: sessionObj.mode, bridgedMemoryCount: 2 },
        } as never);
      }, 10);
      return json({ session: sessionObj, bridgedMemoryCount: 2 });
    }

    if (u.pathname === `/api/mastra/matrix/sessions/${sessionId}/messages` && method === "POST") {
      const msgId = "msg-asst-001";
      setTimeout(() => {
        pushEvent({
          sessionId,
          type: "message.started",
          payload: { messageId: msgId, engine: "opencode", modelId: "claude-sonnet-4" },
        } as never);
        pushEvent({
          sessionId,
          type: "message.part.started",
          payload: {
            messageId: msgId,
            part: {
              kind: "tool",
              partId: "call-1",
              callId: "call-1",
              toolName: "git.status",
              args: { workspacePath: "." },
              status: "running",
              startedAt: new Date().toISOString(),
            },
          },
        } as never);
        pushEvent({
          sessionId,
          type: "message.part.updated",
          payload: {
            messageId: msgId,
            part: {
              kind: "tool",
              partId: "call-1",
              callId: "call-1",
              toolName: "git.status",
              args: { workspacePath: "." },
              status: "success",
              result: { status: "## main" },
              startedAt: new Date().toISOString(),
              completedAt: new Date().toISOString(),
            },
          },
        } as never);
        pushEvent({
          sessionId,
          type: "code.diff",
          payload: {
            filePath: "src/App.tsx",
            originalContent: "const a = 1;\n",
            modifiedContent: "const a = 2;\n",
            unifiedDiff:
              "--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;",
          },
        } as never);
        pushEvent({
          sessionId,
          type: "message.part.started",
          payload: {
            messageId: msgId,
            part: { kind: "text", partId: `${msgId}:0`, text: "" },
          },
        } as never);
        pushEvent({
          sessionId,
          type: "message.part.delta",
          payload: {
            messageId: msgId,
            partId: `${msgId}:0`,
            kind: "text",
            delta: "### Dual-Core CLI Ready\n\nStreaming **Markdown** & inline **Diff** verified.",
          },
        } as never);
        pushEvent({
          sessionId,
          type: "message.completed",
          payload: {
            messageId: msgId,
            engine: "opencode",
            modelId: "claude-sonnet-4",
            usage: { promptTokens: 420, completionTokens: 80 },
            parts: [
              {
                kind: "tool",
                partId: "call-1",
                callId: "call-1",
                toolName: "git.status",
                args: { workspacePath: "." },
                status: "success",
                result: { status: "## main" },
                startedAt: new Date().toISOString(),
              },
              {
                kind: "text",
                partId: `${msgId}:0`,
                text: "### Dual-Core CLI Ready\n\nStreaming **Markdown** & inline **Diff** verified.",
              },
            ],
          },
        } as never);
      }, 25);
      return json({ accepted: true, messageId: msgId, mode: sessionObj.mode }, 202);
    }

    if (u.pathname === `/api/mastra/matrix/sessions/${sessionId}/abort` && method === "POST") {
      aborted = true;
      return json({ aborted: true });
    }

    if (u.pathname === `/api/mastra/matrix/approvals/${approvalId}/decision` && method === "POST") {
      approvedDecision = body?.decision ?? null;
      return json({
        approval: {
          id: approvalId,
          sessionId,
          engine: "opencode",
          toolName: "opencode.shell.exec",
          riskLevel: "high",
          summary: "Run bun test in workspace",
          payload: { command: ["bun", "test"] },
          status: approvedDecision === "deny" ? "denied" : "approved",
          decidedByPlatform: "cli",
          reason: null,
          expiresAt: null,
          createdAt: now,
          decidedAt: now,
        },
      });
    }

    return json({ ok: true });
  };

  const options = parseCliArgs(["--dir", "/tmp/matrix-agent-smoke-workspace"]);
  assert.equal(options.url, process.env.OMNI_SERVER_URL || "http://127.0.0.1:8080");
  const client = new OmniClient({ baseUrl: options.url, fetch: mockFetch });

  const setup = await testRender(() => <App client={client} options={options} />, {
    width: 132,
    height: 38,
    kittyKeyboard: true,
    exitOnCtrlC: false,
  });

  try {
    // 1. Verify Home route
    const homeFrame = await setup.waitForFrame(
      (frame) =>
        frame.includes("Matrix ·") &&
        frame.includes("MLX") &&
        frame.includes("4 MCP") &&
        frame.includes("Matrix Agent v0.1.0"),
      { maxPasses: 60 },
    );
    assert.ok(
      homeFrame.includes("█▀▀█"),
      "Home route should render Matrix Agent shadow-block logo",
    );

    assert.ok(!homeFrame.includes("tab mode"));

    // 3. Submit prompt -> transitions to SessionRoute + shows bottom-left Knight Rider loading + `esc interrupt` while streaming
    await setup.mockInput.typeText("Verify dual-core TUI");
    await setup.flush();
    setup.mockInput.pressEnter();

    const loadingFrame = await setup.waitForFrame(
      (frame) => frame.includes("esc interrupt") && (frame.includes("⬝") || frame.includes("■")),
      { maxPasses: 30 },
    );
    assert.ok(
      loadingFrame.includes("esc interrupt"),
      "Bottom-left prompt footer should render Knight Rider spinner + esc interrupt while running",
    );

    await new Promise((r) => setTimeout(r, 80));
    const sessionFrame = await setup.waitForFrame(
      (frame) =>
        frame.includes("Dual-Core CLI Ready") &&
        frame.includes("Worked for") &&
        frame.includes("← patch src/App.tsx") &&
        frame.includes("▣ Code") &&
        frame.includes("Context") &&
        frame.includes("Modified Files") &&
        frame.includes("MCP Tools"),
      { maxPasses: 80 },
    );
    assert.ok(
      !sessionFrame.includes("esc interrupt"),
      "Loading indicator must disappear once message.completed arrives",
    );
    assert.ok(
      !sessionFrame.includes("git.status"),
      "Completed tool steps should be folded into the Worked-for accordion",
    );
    assert.ok(
      sessionFrame.includes("+1 -1"),
      "Sidebar should show +additions -deletions diff counts",
    );
    assert.ok(sessionFrame.includes("⊙ 4 MCP"), "SessionFooter should display Matrix MCP count");
    assert.ok(sessionFrame.includes("apple.notes.list"), "Sidebar should show Matrix tools");

    // 3.1 Ctrl+O expands the folded activity group and reveals tool calls.
    setup.mockInput.pressKey("o", { ctrl: true });
    const expandedActivity = await setup.waitForFrame((frame) => frame.includes("git.status"), {
      maxPasses: 40,
    });
    assert.ok(
      expandedActivity.includes("Worked for"),
      "Expanded activity should keep its summary header",
    );

    // 4. Escape interrupts an in-flight generation via the raw-sequence handler.
    pushEvent({
      sessionId,
      type: "message.started",
      payload: { messageId: "msg-interrupt-001", engine: "opencode", modelId: "deepseek-flash" },
    } as never);
    await setup.waitForFrame((frame) => frame.includes("esc interrupt"), { maxPasses: 40 });
    setup.mockInput.pressEscape();
    await setup.waitForFrame((frame) => !frame.includes("esc interrupt"), { maxPasses: 40 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(aborted, true, "Esc should POST /abort while a generation is running");

    // 5. Push an approval.requested SSE event -> verify ApprovalPrompt renders & 'y' approves it
    pushEvent({
      sessionId,
      type: "approval.requested",
      payload: {
        request: {
          id: approvalId,
          sessionId,
          engine: "opencode",
          toolName: "opencode.shell.exec",
          riskLevel: "high",
          summary: "Run bun test in workspace",
          payload: { command: ["bun", "test"] },
          status: "pending",
          decidedByPlatform: null,
          reason: null,
          expiresAt: null,
          createdAt: now,
          decidedAt: null,
        },
      },
    } as never);

    await setup.waitForFrame(
      (frame) =>
        frame.includes("Approval required [HIGH]") && frame.includes("Run bun test in workspace"),
      { maxPasses: 50 },
    );
    setup.mockInput.pressKey("y");
    await setup.waitForFrame((frame) => !frame.includes("Approval required [HIGH]"), {
      maxPasses: 50,
    });
    assert.equal(approvedDecision, "approve_once", "Pressing 'y' should submit approve_once");

    // 6. Ctrl+P Command Palette -> search 'theme' -> Ctrl+C clear -> ESC close
    setup.mockInput.pressKey("p", { ctrl: true });
    await setup.waitForFrame(
      (frame) =>
        frame.includes("Commands") &&
        frame.includes("Suggested") &&
        frame.includes("Switch session"),
      { maxPasses: 50 },
    );
    await setup.mockInput.typeText("theme");
    const filteredFrame = await setup.waitForFrame(
      (frame) => frame.includes("Switch theme") && frame.includes("System · ctrl+x t"),
      { maxPasses: 40 },
    );
    assert.ok(!filteredFrame.includes("Mode & Model"), "Flat search should hide category headers");
    setup.mockInput.pressKey("c", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("Suggested"), { maxPasses: 40 });
    setup.mockInput.pressEscape();
    await setup.waitForFrame((frame) => !frame.includes("Commands"), { maxPasses: 40 });

    // 7. Ctrl+X Leader -> 't' Theme Switcher -> select OpenCode Dark
    setup.mockInput.pressKey("x", { ctrl: true });
    await setup.waitForFrame((frame) => frame.includes("LEADER"), { maxPasses: 30 });
    setup.mockInput.pressKey("t");
    await setup.waitForFrame(
      (frame) => frame.includes("Select theme") && frame.includes("OpenCode Dark"),
      { maxPasses: 40 },
    );
    setup.mockInput.pressArrow("down");
    setup.mockInput.pressEnter();
    await setup.flush();

    console.log("✓ All Matrix Agent OpenTUI CLI smoke tests passed!");
  } finally {
    await setup.dispose();
  }
}

void runSmokeTest().catch((err) => {
  console.error("✗ Smoke test failed:", err);
  process.exit(1);
});
