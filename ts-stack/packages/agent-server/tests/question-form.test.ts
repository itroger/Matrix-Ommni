import { describe, expect, test } from "bun:test";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { InMemoryStore } from "@mastra/core/storage";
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
import { followupPayload, withQuestionFollowups } from "../src/mastra/tools/question-followup.ts";
import {
  buildQuestionFormFields,
  formatQuestionAnswers,
  questionTool,
} from "../src/mastra/tools/question-tool.ts";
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

const QUESTIONS = [
  {
    header: "页面目标",
    question: "这个页面主要是为了什么？",
    options: [
      { label: "补齐现有产品功能", description: "沿用当前信息架构" },
      { label: "做全新原型", description: "不受现有产品约束" },
    ],
    multiple: false,
  },
  {
    header: "设计元素",
    question: "想包含哪些元素？",
    options: [{ label: "导航", description: "" }],
    multiple: true,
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
      title: "页面目标",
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
  test("preserves bold questions, numbering and option descriptions", () => {
    const payload = followupPayload("**你更喜欢哪一个？**\n1. **山**：徒步\n2. **海**：潜水");
    expect(payload?.questions[0]?.options).toEqual([
      { label: "**山**", description: "徒步" },
      { label: "**海**", description: "潜水" },
    ]);
  });

  test("leaves conclusions, examples and ambiguous lists alone", () => {
    for (const text of [
      "建议路线：\n1. 山景\n2. 海滩",
      "根据你希望的节奏，推荐以下景点：\n1. 山景\n2. 海滩",
      "示例：\n~~~\n你喜欢哪里？\n~~~",
      "请选出一项：\n1. A\n2. A",
      "任务已经完成。",
    ])
      expect(followupPayload(text)).toBeUndefined();
  });

  test("empty options always render as free text", () => {
    expect(
      buildQuestionFormFields([{ question: "Why?", multiple: true, options: [] }])[0]?.type,
    ).toBe("string");
  });

  for (const { cancel, count, abort, sequential, prose } of [
    { cancel: false, count: 1 },
    { cancel: true, count: 1 },
    { cancel: false, count: 1, abort: true },
    { cancel: false, count: 2 },
    { cancel: false, count: 3, sequential: true },
    { cancel: false, count: 3, sequential: true, prose: true },
  ]) {
    test(`Mastra handles ${prose ? "prose " : ""}${count} question(s) on ${abort ? "abort" : cancel ? "cancel" : "reply"}`, async () => {
      let calls = 0;
      let prompt = "";
      const cardSteps: boolean[] = [];
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          const ask = calls++ < (sequential ? count : 1) && (!prose || calls === 1);
          const delta =
            prose && calls === 2
              ? "你希望有哪些额外要求？"
              : prose && calls === 3
                ? "请从以下三个维度中选择一个：\n1. **【景观】**：山景\n2. **【活动】**：徒步\n3. **【环境】**：海滩\n你可以直接告诉我你的选择。"
                : "finished";
          prompt = JSON.stringify(options.prompt);
          cardSteps.push(
            prompt.includes("call question again") &&
              Boolean(options.tools?.some((tool) => tool.name === "question")),
          );
          const reason = ask ? "tool-calls" : "stop";
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start", warnings: [] },
                ...(ask
                  ? Array.from({ length: sequential ? 1 : count }, (_, i) => ({
                      type: "tool-call",
                      toolCallId: `call${sequential ? calls : i}`,
                      toolName: "question",
                      input: JSON.stringify({
                        questions:
                          sequential && calls === 2
                            ? [{ question: "还有什么要求？", options: [] }]
                            : QUESTIONS,
                      }),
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
        model: withQuestionFollowups(model, () => deadline.touch()),
        tools: { question: questionTool },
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
      bus.subscribe(SESSION_ID, (event) => {
        if (event.type !== "form.requested") return;
        forms++;
        const id = gate.listForms(SESSION_ID)[0]!.id;
        if (abort) controller.abort();
        else if (cancel) gate.cancel(SESSION_ID, id);
        else if (prose && forms === 3) gate.reply(SESSION_ID, id, { q0: "**【活动】**" });
        else if (sequential && forms === 2) gate.reply(SESSION_ID, id, { q0: "适配移动端" });
        else gate.reply(SESSION_ID, id, { q0: "做全新原型", q1: ["导航"] });
      });
      try {
        await consumeStreamWithApprovals({
          agent,
          initialResult: await mastra.getAgent("agent").stream("ask"),
          signal: controller.signal,
          smoothing: { delayInMs: 0, chunking: "word" },
          baseStreamOptions: { abortSignal: deadline.signal },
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
        expect(forms).toBe(count);
        expect(gate.listForms(SESSION_ID)).toHaveLength(0);
        if (abort) {
          expect(calls).toBe(1);
          return;
        }
        expect(prompt.split(cancel ? "dismissed" : "User has answered").length - 1).toBe(count);
        if (sequential) {
          expect(cardSteps).toEqual([true, true, true, true]);
          expect(prompt).toContain("适配移动端");
          if (prose) expect(prompt).toContain("**【活动】**");
        }
        expect(adapter.fullText).toBe("finished");
        expect(calls).toBe(sequential ? count + 1 : 2);
      } finally {
        deadline.dispose();
      }
    });
  }

  test("flattens multiline and array answers deterministically", () => {
    expect(
      formatQuestionAnswers(
        [
          { question: "Q1", options: [], multiple: false },
          { question: "Q2", options: [], multiple: true },
        ],
        { q0: "A", q1: ["B", "C"] },
      ),
    ).toBe(
      'User has answered your questions: "Q1"="A", "Q2"="B, C". You can now continue with the user\'s answers in mind.',
    );
  });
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
