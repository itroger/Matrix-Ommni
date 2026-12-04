import { describe, expect, test } from "bun:test";
import type {
  OpenCodeClient,
  SessionMessageAssistant,
  SessionMessageInfo,
  SessionMessageUser,
} from "@opencode/client";
import { assistantToParts, reconcileTurn } from "../src/engines/opencode-parts.ts";

function assistant(
  id: string,
  created: number,
  content: SessionMessageAssistant["content"],
  extra: Partial<SessionMessageAssistant> = {},
): SessionMessageAssistant {
  return {
    id,
    type: "assistant",
    agent: "build",
    model: { providerID: "deepseek-direct", id: "deepseek-chat" } as never,
    time: { created, completed: created + 10 },
    content,
    ...extra,
  };
}

function user(id: string, created: number, text = "hi"): SessionMessageUser {
  return { id, type: "user", time: { created }, text } as SessionMessageUser;
}

describe("assistantToParts", () => {
  test("keeps the authoritative text/reasoning/tool order", () => {
    const message = assistant("msg_1", 1000, [
      { type: "reasoning", text: "thinking" },
      {
        type: "tool",
        id: "tool_1",
        name: "read",
        time: { created: 1001, ran: 1002, completed: 1003 },
        state: {
          status: "completed",
          input: { filePath: "README.md" },
          content: [{ type: "text", text: "file body" }],
        },
      },
      { type: "text", text: "final answer" },
    ]);

    const parts = assistantToParts(message);
    expect(parts.map((part) => part.kind)).toEqual(["reasoning", "tool", "text"]);
    const tool = parts[1];
    if (tool?.kind !== "tool") throw new Error("expected tool part");
    expect(tool.toolName).toBe("read");
    expect(tool.status).toBe("success");
    expect(tool.result).toBe("file body");
    expect(parts[2]?.kind === "text" ? parts[2].text : "").toBe("final answer");
  });

  test("maps failed tools with their structured error", () => {
    const message = assistant("msg_1", 1000, [
      {
        type: "tool",
        id: "tool_2",
        name: "shell",
        time: { created: 1001, ran: 1002, completed: 1003 },
        state: {
          status: "error",
          input: { command: "false" },
          error: { type: "tool.error", message: "boom" },
        },
      },
    ]);

    const [tool] = assistantToParts(message);
    expect(tool?.kind).toBe("tool");
    if (tool?.kind !== "tool") throw new Error("expected tool part");
    expect(tool.status).toBe("error");
    expect(tool.result).toEqual({ type: "tool.error", message: "boom" });
  });
});

describe("reconcileTurn", () => {
  const contextMessages: SessionMessageInfo[] = [
    user("user_1", 900, "previous"),
    assistant("msg_old", 950, [{ type: "text", text: "old answer" }], {
      finish: "stop",
    }),
    user("user_2", 1000, "analyze"),
    assistant("msg_1", 1001, [
      { type: "reasoning", text: "step one" },
      { type: "text", text: "intermediate" },
    ]),
    assistant("msg_2", 1002, [
      {
        type: "tool",
        id: "tool_1",
        name: "read",
        time: { created: 1002, ran: 1002, completed: 1003 },
        state: {
          status: "completed",
          input: { filePath: "README.md" },
          content: [{ type: "text", text: "body" }],
        },
      },
    ]),
    assistant("msg_3", 1003, [], {
      finish: "error",
      error: { type: "aborted", message: "Step interrupted" },
    }),
  ];

  function clientWith(context: () => Promise<SessionMessageInfo[]>): OpenCodeClient {
    return {
      session: { context },
    } as unknown as OpenCodeClient;
  }

  test("uses the turn's assistant messages in order and surfaces interruption", async () => {
    const result = await reconcileTurn({
      client: clientWith(async () => contextMessages),
      sessionID: "ses_1",
      assistantMessageIds: new Set(["msg_1", "msg_2", "msg_3"]),
      turnStartedAt: 990,
    });

    expect(result.authoritative).toBe(true);
    expect(result.parts.map((part) => part.kind)).toEqual([
      "reasoning",
      "text",
      "tool",
    ]);
    expect(result.text).toBe("intermediate");
    expect(result.reasoning).toBe("step one");
    expect(result.finish).toBe("error");
    expect(result.interrupted).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.turnUserMessageId).toBe("user_2");
  });

  test("does not include earlier turns when tracked ids are available", async () => {
    const result = await reconcileTurn({
      client: clientWith(async () => contextMessages),
      sessionID: "ses_1",
      assistantMessageIds: new Set(["msg_2"]),
      turnStartedAt: 1000,
    });

    // msg_1/msg_3 are newer than turnStartedAt, so time-based reconciliation
    // still includes them; msg_old (before the turn) must never appear.
    expect(result.parts.some((part) => part.kind === "text" && part.text === "old answer")).toBe(
      false,
    );
  });

  test("falls back to message.get when session.context is unavailable", async () => {
    const message = assistant("msg_1", 1001, [{ type: "text", text: "recovered" }]);
    const client = {
      session: {
        context: async () => {
          throw new Error("compacted");
        },
        message: {
          get: async () => message,
        },
      },
    } as unknown as OpenCodeClient;

    const result = await reconcileTurn({
      client,
      sessionID: "ses_1",
      assistantMessageIds: new Set(["msg_1"]),
      turnStartedAt: 1000,
    });

    expect(result.authoritative).toBe(true);
    expect(result.text).toBe("recovered");
  });

  test("reports non-aborted errors", async () => {
    const result = await reconcileTurn({
      client: clientWith(async () => [
        user("user_1", 1000),
        assistant("msg_1", 1001, [], {
          finish: "error",
          error: { type: "provider.error", message: "rate limited" },
        }),
      ]),
      sessionID: "ses_1",
      assistantMessageIds: new Set(["msg_1"]),
      turnStartedAt: 1000,
    });

    expect(result.authoritative).toBe(true);
    expect(result.interrupted).toBe(false);
    expect(result.error).toEqual({ type: "provider.error", message: "rate limited" });
  });
});
