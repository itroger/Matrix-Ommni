import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AgentNetworkStreamEvent, ModelTier } from "@matrix-agent/shared-types";
import { MatrixAgentNetworkEngine } from "../src/network/mastra-network.ts";
import { registerMastraRoutes } from "../src/routes/mastra-routes.ts";
import { MatrixTelemetry } from "../src/telemetry/mastra-telemetry.ts";

function createDelegationMockModel(options?: { failStream?: boolean }) {
  let supervisorStep = 0;

  return {
    specificationVersion: "v2" as const,
    provider: "mock-network",
    modelId: "mock-network-v2",
    supportedUrls: {},
    async doGenerate(params: any) {
      const promptText = JSON.stringify(params?.prompt ?? "");
      const hasSubagentTools =
        Array.isArray(params?.tools) &&
        params.tools.some((t: any) => String(t?.name ?? "").startsWith("agent-"));

      if (hasSubagentTools && !promptText.includes("Research findings: Matrix uses pgvector")) {
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "call-research-gen-1",
              toolName: "agent-researchAgent",
              input: JSON.stringify({ prompt: "Lookup architecture facts" }),
            },
          ],
          finishReason: "tool-calls" as const,
          usage: { inputTokens: 20, outputTokens: 15, totalTokens: 35 },
          warnings: [],
        };
      }

      const text = hasSubagentTools
        ? "综合研究结果：Matrix-AI 基于 Mastra 与 pgvector 构建。"
        : "Research findings: Matrix uses pgvector and Mastra.";

      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 18, outputTokens: 24, totalTokens: 42 },
        warnings: [],
      };
    },
    async doStream(params: any) {
      if (options?.failStream) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({
              type: "error",
              error: new Error("Simulated network stream failure"),
            });
            controller.close();
          },
        });
        return { stream };
      }

      const promptText = JSON.stringify(params?.prompt ?? "");
      const hasSubagentTools =
        Array.isArray(params?.tools) &&
        params.tools.some((t: any) => String(t?.name ?? "").startsWith("agent-"));

      if (hasSubagentTools && supervisorStep === 0) {
        supervisorStep += 1;
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({
              type: "tool-call",
              toolCallId: "call-research-stream-1",
              toolName: "agent-researchAgent",
              input: JSON.stringify({ prompt: "Check RAG and memory architecture" }),
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 22, outputTokens: 16, totalTokens: 38 },
            });
            controller.close();
          },
        });
        return { stream };
      }

      if (!hasSubagentTools) {
        // Subagent (researchAgent) streaming response
        const subText = "Research findings: Matrix uses pgvector and Mastra.";
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "sub-1" });
            controller.enqueue({ type: "text-delta", id: "sub-1", delta: subText.slice(0, 20) });
            controller.enqueue({ type: "text-delta", id: "sub-1", delta: subText.slice(20) });
            controller.enqueue({ type: "text-end", id: "sub-1" });
            controller.enqueue({
              type: "finish",
              finishReason: "stop",
              usage: { inputTokens: 12, outputTokens: 18, totalTokens: 30 },
            });
            controller.close();
          },
        });
        return { stream };
      }

      // Supervisor final synthesis step
      const finalPart1 = "多智能体协作结论：";
      const finalPart2 = promptText.includes("pgvector")
        ? "已整合 Research Agent 提供的 pgvector 与 Mastra 架构信息。"
        : "已完成任务汇总。";

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "sup-1" });
          controller.enqueue({ type: "text-delta", id: "sup-1", delta: finalPart1 });
          controller.enqueue({ type: "text-delta", id: "sup-1", delta: finalPart2 });
          controller.enqueue({ type: "text-end", id: "sup-1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 30, outputTokens: 26, totalTokens: 56 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

function createHarness(options?: { failStream?: boolean }) {
  const telemetry = new MatrixTelemetry();
  const mockModel = createDelegationMockModel(options);

  const modelRouter = {
    resolve(tier: ModelTier) {
      return {
        tier,
        provider: "mock-network",
        modelId: mockModel.modelId,
        isLocal: false,
        model: mockModel,
      };
    },
    async executeWithGuard<T>(_resolved: unknown, _label: string, fn: () => Promise<T>) {
      return fn();
    },
  } as any;

  const evalsEngine = {
    async evaluateTurn(params: { input: string; output: string; modelId: string }) {
      return {
        id: "eval-net-1",
        timestamp: new Date().toISOString(),
        source: "network" as const,
        modelId: params.modelId,
        inputPreview: params.input.slice(0, 60),
        outputPreview: params.output.slice(0, 60),
        scores: {
          completeness: 0.9,
          relevancy: 0.92,
          faithfulness: 0.95,
          overall: 0.92,
        },
        verdict: "pass" as const,
      };
    },
  } as any;

  const networkEngine = new MatrixAgentNetworkEngine({
    modelRouter,
    store: {
      getWorkingMemory: async () => "",
      semanticRecall: async () => [],
    } as any,
    mcpHub: {
      invokeTool: async () => ({ ok: true }),
    } as any,
    ragEngine: {
      query: async () => [],
    } as any,
    evalsEngine,
    telemetry,
  });

  const app = new Hono();
  registerMastraRoutes(app, {
    store: {} as any,
    workflowEngine: {} as any,
    ragEngine: {} as any,
    mcpHub: {} as any,
    networkEngine,
    evalsEngine,
    telemetry,
  });

  return { networkEngine, telemetry, app };
}

describe("MatrixAgentNetworkEngine streaming (network.stream)", () => {
  test("streamTask emits delegation events, text deltas, and final evaluated network-result", async () => {
    const { networkEngine, telemetry } = createHarness();
    const handle = await networkEngine.streamTask({
      task: "结合知识库总结 Matrix-AI 架构",
      modelTier: "cloud-fast",
    });

    const events: AgentNetworkStreamEvent[] = [];
    for await (const event of handle.stream) {
      events.push(event);
    }

    const types = events.map((e) => e.type);
    expect(types[0]).toBe("network-start");
    expect(types).toContain("agent-delegation-start");
    expect(types).toContain("agent-delegation-finish");
    expect(types).toContain("text-delta");
    expect(types[types.length - 1]).toBe("network-result");

    const delegationStart = events.find((e) => e.type === "agent-delegation-start");
    expect(delegationStart?.agent).toBe("researchAgent");
    expect(delegationStart?.toolCallId).toBe("call-research-stream-1");

    const streamedText = events
      .filter((e) => e.type === "text-delta")
      .map((e) => e.delta ?? "")
      .join("");
    expect(streamedText).toContain("多智能体协作结论：");
    expect(streamedText).toContain("pgvector");

    const resultEvent = events.find((e) => e.type === "network-result");
    expect(resultEvent?.result).toBeDefined();
    expect(resultEvent?.result?.finalAnswer).toBe(streamedText);
    expect(resultEvent?.result?.delegatedAgents).toEqual(["researchAgent"]);
    expect(resultEvent?.result?.interactionHistory.researchAgent?.length).toBe(1);
    expect(resultEvent?.result?.evaluation.verdict).toBe("pass");

    const spans = await telemetry.listSpans(10);
    expect(spans.some((s) => s.name === "mastra.network.stream" && s.status === "ok")).toBe(true);
  });

  test("streamTask emits network-error and marks OTel span error on model failure", async () => {
    const { networkEngine, telemetry } = createHarness({ failStream: true });
    const handle = await networkEngine.streamTask({
      task: "触发流式异常",
      modelTier: "cloud-fast",
    });

    const events: AgentNetworkStreamEvent[] = [];
    for await (const event of handle.stream) {
      events.push(event);
    }

    const errorEvent = events.find((e) => e.type === "network-error");
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.error).toContain("Simulated network stream failure");
    expect(events.some((e) => e.type === "network-result")).toBe(false);

    const spans = await telemetry.listSpans(10);
    expect(spans.some((s) => s.name === "mastra.network.stream" && s.status === "error")).toBe(
      true,
    );
  });

  test("POST /api/v1/network/stream streams SSE events and rejects invalid payloads", async () => {
    const { app } = createHarness();

    // Invalid payload returns 400
    const badRes = await app.request("/api/v1/network/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "" }),
    });
    expect(badRes.status).toBe(400);

    // Valid streaming request returns text/event-stream
    const streamRes = await app.request("/api/v1/network/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "分析项目架构", modelTier: "cloud-fast" }),
    });
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");

    const rawSse = await streamRes.text();
    const received: AgentNetworkStreamEvent[] = [];
    for (const block of rawSse.split("\n\n")) {
      const dataLine = block
        .split("\n")
        .find((line) => line.startsWith("data:"));
      if (!dataLine) continue;
      received.push(JSON.parse(dataLine.slice(5).trim()) as AgentNetworkStreamEvent);
    }

    expect(received.some((e) => e.type === "network-start")).toBe(true);
    expect(received.some((e) => e.type === "agent-delegation-start")).toBe(true);
    expect(received.some((e) => e.type === "text-delta")).toBe(true);
    const resultEvent = received.find((e) => e.type === "network-result");
    expect(resultEvent?.result?.delegatedAgents).toEqual(["researchAgent"]);
    expect(resultEvent?.result?.finalAnswer).toContain("多智能体协作结论：");
  });

  test("POST /api/v1/network/run remains backwards compatible", async () => {
    const { app } = createHarness();
    const res = await app.request("/api/v1/network/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ task: "非流式兼容测试", modelTier: "cloud-fast" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { delegatedAgents: string[]; finalAnswer: string };
    expect(body.delegatedAgents).toEqual(["researchAgent"]);
    expect(body.finalAnswer).toContain("Matrix-AI");
  });
});
