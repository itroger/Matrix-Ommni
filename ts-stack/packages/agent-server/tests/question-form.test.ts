import { describe, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
import { type AskUserSuspendPayload, askUserTool } from "@mastra/core/tools";
import type { FormRequest, Session } from "@matrix-agent/shared-types";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import { Hono } from "hono";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { TurnDeadline } from "../src/engines/turn-deadline.ts";
import { consumeStreamWithApprovals } from "../src/engines/turn-stream.ts";
import { QuestionGate } from "../src/forms/question-gate.ts";
import {
  MastraTurnStreamAdapter,
  MatrixToolPartEmitter,
} from "../src/mastra/adapters/stream-adapter.ts";
import { buildTurnInstructions } from "../src/mastra/context/turn-context.ts";
import type { MatrixMCPHub } from "../src/mastra/mcp/mastra-mcp.ts";
import type { MatrixMemoryEngine } from "../src/mastra/memory/mastra-memory.ts";
import { buildQuestionFormFields, questionHooks } from "../src/mastra/tools/question-tool.ts";
import { registerFormRoutes } from "../src/routes/core/form-routes.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

const SESSION: Session = {
  id: SESSION_ID,
  mode: "chat",
  title: "Test",
  workspacePath: null,
  mastraThreadId: null,
  opencodeSessionId: "previous-session",
  modelTier: "local",
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

const QUESTIONS: AskUserSuspendPayload[] = [
  {
    question: "这个页面主要是为了什么？",
    options: [
      { label: "补齐现有产品功能", description: "沿用当前信息架构" },
      { label: "做全新原型", description: "不受现有产品约束" },
    ],
    selectionMode: "single_select",
  },
  {
    question: "想包含哪些元素？",
    options: [{ label: "导航" }, { label: "页脚" }],
    selectionMode: "multi_select",
  },
];

const TRAVEL = [
  {
    question: "你更倾向于哪种类型的旅行体验？",
    options: [{ label: "兴趣偏好", description: "偏好自然风光、历史古迹或城市文化。" }],
  },
  {
    question: "你最想在旅途中做些什么？",
    options: [{ label: "活动类型", description: "例如：海岛度假、徒步探险、城市漫游等。" }],
  },
  {
    question: "关于目的地，你有哪些基本的限制或要求？",
    options: [
      { label: "基本约束", description: "例如：国内/国外、气候偏好（避暑/避寒）、预算范围等。" },
    ],
  },
];

describe("QuestionGate", () => {
  test("emits a form, lists it for reconnect, and resolves with the submitted answer", async () => {
    const bus = new SSEEventBus();
    const events: string[] = [];
    bus.subscribe(SESSION_ID, (event) => events.push(event.type));
    const gate = new QuestionGate(bus);

    const pending = gate.ask({
      sessionId: SESSION_ID,
      title: "Questions",
      fields: buildQuestionFormFields(QUESTIONS),
    });
    await tick();

    const forms = gate.listForms(SESSION_ID);
    expect(forms).toHaveLength(1);
    expect(forms[0]).toMatchObject({ sessionId: SESSION_ID, title: "Questions" });
    expect(forms[0]!.fields[0]).toMatchObject({
      key: "q0",
      type: "string",
      title: "问题 1",
      description: "这个页面主要是为了什么？",
      required: true,
    });
    expect(forms[0]!.fields[1]).toMatchObject({ key: "q1", type: "multiselect" });

    expect(gate.reply("other-session", forms[0]!.id, { q0: "做全新原型" })).toBe(false);
    expect(gate.reply(SESSION_ID, forms[0]!.id, { q0: "做全新原型", q1: ["导航"] })).toBe(true);
    expect(await pending).toEqual({
      answered: true,
      answer: { q0: "做全新原型", q1: ["导航"] },
    });
    expect(gate.listForms(SESSION_ID)).toEqual([]);
    expect(events).toEqual(["form.requested", "form.resolved"]);
  });

  test("cancels pending questions on cancel, abort, session deletion and timeout", async () => {
    const bus = new SSEEventBus();
    const gate = new QuestionGate(bus);

    const cancelled = gate.ask({
      sessionId: SESSION_ID,
      title: "Questions",
      fields: buildQuestionFormFields(QUESTIONS),
    });
    await tick();
    const formId = gate.listForms(SESSION_ID)[0]!.id;
    expect(gate.cancel(SESSION_ID, formId)).toBe(true);
    expect(await cancelled).toEqual({ answered: false });

    const controller = new AbortController();
    const aborted = gate.ask({
      sessionId: SESSION_ID,
      title: "Questions",
      fields: buildQuestionFormFields(QUESTIONS),
      signal: controller.signal,
    });
    controller.abort();
    expect(await aborted).toEqual({ answered: false });

    const forgotten = gate.ask({
      sessionId: SESSION_ID,
      title: "Questions",
      fields: buildQuestionFormFields(QUESTIONS),
    });
    await tick();
    gate.forgetSession(SESSION_ID);
    expect(await forgotten).toEqual({ answered: false });
    expect(gate.listForms(SESSION_ID)).toEqual([]);

    const timedOut = gate.ask({
      sessionId: SESSION_ID,
      title: "Questions",
      fields: buildQuestionFormFields(QUESTIONS),
      timeoutMs: 1,
    });
    expect(await timedOut).toEqual({ answered: false });
  });
});

describe("question tool", () => {
  test("rejects category-only and duplicate choices without inventing answers", async () => {
    for (const input of [
      ...TRAVEL,
      { question: "重复", options: [{ label: "A" }, { label: " A " }] },
    ]) {
      expect(
        await questionHooks.beforeToolCall?.({ toolName: askUserTool.id, input, context: {} }),
      ).toMatchObject({ proceed: false, output: { isError: true } });
    }
  });

  test("preserves markdown and descriptions, and leaves free text open", () => {
    const fields = buildQuestionFormFields([
      {
        question: "你更喜欢哪一个？",
        options: [
          { label: "**山**", description: "徒步" },
          { label: "海", description: "潜水" },
        ],
      },
      { question: "Why?" },
    ]);
    expect(fields[0]?.options?.[0]).toEqual({
      value: "**山**",
      label: "**山**",
      description: "徒步",
    });
    expect(fields[1]?.options).toBeUndefined();
  });

  for (const mode of [
    "reply",
    "cancel",
    "abort",
    "parallel",
    "parallel-overflow",
    "sequential",
    "repair",
    "prose",
  ]) {
    test(`native ask_user: ${mode}`, async () => {
      let calls = 0;
      let prompt = "";
      const cardSteps: boolean[] = [];
      const sequential = mode === "sequential";
      const overflow = mode === "parallel-overflow";
      const parallel = mode === "parallel" || overflow;
      const abort = mode === "abort";
      const cancel = mode === "cancel";
      const prose = "根据你希望的节奏，建议路线：\n1. 山景\n2. 海滩";
      const prompts = overflow
        ? Array.from({ length: 8 }, (_, i) => ({
            question: `第 ${i + 1} 个问题？`,
            options: [{ label: `选项${i + 1}A` }, { label: `选项${i + 1}B` }],
          }))
        : [...QUESTIONS, { question: "还有什么要求？" }];
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          const step = calls++;
          const inputs =
            mode === "repair" && step === 0
              ? [TRAVEL[0]]
              : sequential
                ? prompts.slice(step, step + 1)
                : step === (mode === "repair" ? 1 : 0)
                  ? parallel
                    ? prompts
                    : QUESTIONS.slice(0, 1)
                  : [];
          const ask = inputs.length > 0;
          const delta = mode === "prose" ? prose : "finished";
          prompt = JSON.stringify(options.prompt);
          cardSteps.push(
            prompt.includes("call ask_user again") &&
              Boolean(options.tools?.some((tool) => tool.name === askUserTool.id)),
          );
          const reason = ask ? "tool-calls" : "stop";
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start", warnings: [] },
                ...(ask
                  ? inputs.map((input, i) => ({
                      type: "tool-call",
                      toolCallId: `call-${step}-${i}`,
                      toolName: askUserTool.id,
                      input: JSON.stringify(input),
                    }))
                  : [
                      { type: "text-start", id: "t" },
                      { type: "text-delta", id: "t", delta: delta.slice(0, 4) },
                      { type: "text-delta", id: "t", delta: delta.slice(4) },
                      { type: "text-end", id: "t" },
                    ]),
                {
                  type: "finish",
                  finishReason: { unified: reason, raw: reason },
                  usage: {
                    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 1, text: 1, reasoning: 0 },
                  },
                },
              ],
            }),
          };
        },
      });
      const agent = new Agent({
        id: "qa",
        name: "qa",
        instructions: buildTurnInstructions({
          session: SESSION,
          input: { content: "ask", platform: "cli" },
          calendarCreateAvailable: false,
          pupAutoImage: false,
          hasCodeWorkspace: false,
          canDelegate: false,
          explicitSkillPrompt: null,
        }),
        model,
        tools: { ask_user: askUserTool },
      });
      const mastra = new Mastra({ agents: { agent }, storage: new InMemoryStore({ id: "test" }) });
      const bus = new SSEEventBus();
      const gate = new QuestionGate(bus, 1000);
      const controller = new AbortController();
      const deadline = new TurnDeadline(2000, controller.signal);
      const adapter = new MastraTurnStreamAdapter({
        bus,
        sessionId: SESSION_ID,
        assistantMessageId: "msg",
        pupAutoImage: false,
        toolEmitter: new MatrixToolPartEmitter(bus),
        mcpHub: {} as MatrixMCPHub,
        memoryEngine: {} as MatrixMemoryEngine,
        deadline,
      });
      let forms = 0;
      const transcripts: unknown[] = [];
      const completed: unknown[] = [];
      const fieldCounts: number[] = [];
      bus.subscribe(SESSION_ID, (event) => {
        if (event.type === "message.part.started" && event.payload.part.kind === "tool") {
          transcripts.push(event.payload.part);
        }
        if (event.type === "message.part.updated" && event.payload.part.kind === "tool")
          completed.push(event.payload.part);
        if (event.type !== "form.requested") return;
        forms++;
        const { id, fields } = gate.listForms(SESSION_ID)[0]!;
        fieldCounts.push(fields.length);
        if (abort) controller.abort();
        else if (cancel) gate.cancel(SESSION_ID, id);
        else {
          gate.reply(
            SESSION_ID,
            id,
            Object.fromEntries(
              fields.map((f) => [
                f.key,
                f.type === "multiselect"
                  ? (f.options ?? []).map((o) => o.value)
                  : (f.options?.at(-1)?.value ?? "适配移动端"),
              ]),
            ),
          );
        }
      });
      try {
        await consumeStreamWithApprovals({
          agent,
          initialResult: await mastra.getAgent("agent").stream("ask", { hooks: questionHooks }),
          signal: controller.signal,
          smoothing: { delayInMs: 0, chunking: "word" },
          baseStreamOptions: { abortSignal: deadline.signal, hooks: questionHooks },
          questionGate: gate,
          sessionId: SESSION_ID,
          streamAdapter: adapter,
          approvalGate: {
            requireApproval: async () => {
              throw Error("Unexpected approval");
            },
          },
          mcpHub: { getTool: () => undefined },
        });
        expect(fieldCounts).toEqual(Array(overflow ? 8 : sequential || parallel ? 3 : 1).fill(1));
        expect(gate.listForms(SESSION_ID)).toHaveLength(0);
        expect(transcripts.at(-1)).toMatchObject({
          toolName: "question",
          args: {
            questions: [
              {
                question: overflow
                  ? "第 8 个问题？"
                  : parallel || sequential
                    ? "还有什么要求？"
                    : QUESTIONS[0]?.question,
              },
            ],
          },
        });
        if (abort) {
          expect(calls).toBe(1);
          return;
        }
        expect(transcripts).toHaveLength(overflow ? 8 : sequential || parallel ? 3 : 1);
        expect(completed).toHaveLength(transcripts.length);
        expect(completed[0]).toMatchObject({
          toolName: "question",
          status: "success",
          result: cancel
            ? "The user dismissed this question"
            : overflow
              ? "选项1B"
              : "做全新原型",
        });
        expect(cardSteps.every(Boolean)).toBe(true);
        if (cancel) expect(prompt).toContain("dismissed");
        else expect(prompt).toContain(overflow ? "User answered: 选项1B" : "User answered: 做全新原型");
        if (overflow) {
          expect(prompt).toContain("User answered: 选项1B");
          expect(prompt).toContain("User answered: 选项8B");
        } else if (sequential || parallel) {
          expect(prompt).toContain("User answered: 导航, 页脚");
          expect(prompt).toContain("User answered: 适配移动端");
        }
        if (mode === "repair") expect(prompt).toContain("Retry ask_user");
        expect(adapter.fullText).toBe(mode === "prose" ? prose : "finished");
        expect(calls).toBe(sequential ? 4 : mode === "repair" ? 3 : 2);
      } finally {
        deadline.dispose();
      }
    });
  }
});

describe("form routes", () => {
  for (const openCodeEnabled of [true, false]) {
    test(`local forms stay isolated with OpenCode enabled=${openCodeEnabled}`, async () => {
      const bus = new SSEEventBus();
      const gate = new QuestionGate(bus);
      const session = { ...SESSION };
      let openCodeCalls = 0;
      const app = new Hono();
      registerFormRoutes(app, "/api", {
        store: { getSession: async (id: string) => (id === SESSION_ID ? session : null) },
        opencodeEngine: {
          listForms: async () => {
            openCodeCalls += 1;
            return [] as FormRequest[];
          },
          replyForm: async () => {
            openCodeCalls += 1;
          },
          cancelForm: async () => {
            openCodeCalls += 1;
          },
        },
        openCodeEnabled,
        questionGate: gate,
      });

      const pending = gate.ask({
        sessionId: SESSION_ID,
        title: "Questions",
        fields: buildQuestionFormFields(QUESTIONS),
      });
      await tick();

      const list = await app.request(`/api/sessions/${SESSION_ID}/forms`);
      expect(list.status).toBe(200);
      const body = (await list.json()) as { forms: FormRequest[] };
      expect(body.forms).toHaveLength(1);
      expect(openCodeCalls).toBe(openCodeEnabled ? 1 : 0); // listForms still merges remote forms

      const path = `/api/sessions/${SESSION_ID}/forms/${body.forms[0]!.id}`;
      for (const answer of [
        {},
        { q0: "未知", q1: ["导航"] },
        { q0: "做全新原型", q1: [] },
        { q0: "做全新原型", q1: "导航" },
        { q0: "做全新原型", q1: ["未知"] },
      ]) {
        expect(
          (await app.request(`${path}/reply`, { method: "POST", body: JSON.stringify({ answer }) }))
            .status,
        ).toBe(400);
        expect(gate.listForms(SESSION_ID)).toHaveLength(1);
      }
      const reply = await app.request(
        `/api/sessions/${SESSION_ID}/forms/${encodeURIComponent(body.forms[0]!.id)}/reply`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ answer: { q0: "做全新原型", q1: ["导航"] } }),
        },
      );
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ replied: true });
      for (const action of ["reply", "cancel"]) {
        expect(
          (
            await app.request(`${path}/${action}`, {
              method: "POST",
              body: JSON.stringify({ answer: {} }),
            })
          ).status,
        ).toBe(404);
      }
      expect(openCodeCalls).toBe(openCodeEnabled ? 1 : 0);
      expect(await pending).toEqual({
        answered: true,
        answer: { q0: "做全新原型", q1: ["导航"] },
      });
    });
  }
});
