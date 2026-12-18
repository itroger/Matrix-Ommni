import { describe, expect, test } from "bun:test";
import type { MastraClient } from "@mastra/client-js";
import { listWorkflowSummaries, OmniClient, streamWorkflowRun } from "../src/index.ts";

describe("direct @mastra/client-js usage", () => {
  test("OmniClient.getMastraClient() points official Memory/Workflow calls at native MastraServer routes", async () => {
    const requests: Array<{ url: string; method: string; auth: string | null }> = [];
    const client = new OmniClient({
      baseUrl: "http://localhost:3000/",
      authToken: "secret-token",
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          method: init?.method ?? "GET",
          auth: new Headers(init?.headers ?? {}).get("authorization"),
        });
        if (url.includes("/memory/search")) {
          return Response.json({ results: [{ id: "hit-1", content: "remembered" }] });
        }
        if (url.includes("/memory/threads/")) {
          return Response.json({ workingMemory: "# User Profile\n- Name: Roger" });
        }
        if (url.includes("/workflows")) {
          return Response.json({
            "daily-briefing": { name: "Daily Briefing", description: "Brief me" },
          });
        }
        return Response.json({});
      },
    });

    const mastra = client.getMastraClient();
    const workingMemory = await mastra.getWorkingMemory({
      agentId: "matrixChat",
      threadId: "matrix-working-memory-anchor",
      resourceId: "matrix-chat",
    });
    expect(workingMemory).toMatchObject({
      workingMemory: "# User Profile\n- Name: Roger",
    });

    const memories = await mastra.searchMemory({
      agentId: "matrixChat",
      resourceId: "matrix-chat",
      searchQuery: "Roger",
      memoryConfig: { semanticRecall: { topK: 8, messageRange: { before: 0, after: 0 } } },
    });
    expect(memories).toMatchObject({ results: [{ id: "hit-1", content: "remembered" }] });

    const workflows = await listWorkflowSummaries(mastra);
    expect(workflows).toEqual([
      {
        id: "daily-briefing",
        name: "Daily Briefing",
        description: "Brief me",
        supportsSuspendResume: true,
      },
    ]);

    expect(requests).toEqual([
      {
        url: "http://localhost:3000/api/mastra/memory/threads/matrix-working-memory-anchor/working-memory?agentId=matrixChat&resourceId=matrix-chat",
        method: "GET",
        auth: "Bearer secret-token",
      },
      {
        url: expect.stringContaining("http://localhost:3000/api/mastra/memory/search?"),
        method: "GET",
        auth: "Bearer secret-token",
      },
      {
        url: "http://localhost:3000/api/mastra/workflows",
        method: "GET",
        auth: "Bearer secret-token",
      },
    ]);
  });

  test("streamWorkflowRun creates one native run handle and streams its events", async () => {
    let createRunCalls = 0;
    let streamCalls = 0;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({
          type: "workflow-step-start",
          payload: { stepId: "step-1", status: "running" },
          runId: "run-1",
        });
        controller.close();
      },
    });
    const run = {
      runId: "run-1",
      stream: async (params: { inputData: Record<string, unknown> }) => {
        streamCalls += 1;
        expect(params.inputData).toEqual({ topic: "audit" });
        return stream;
      },
      resumeStream: async () => stream,
    };
    const workflow = {
      createRun: async (params?: unknown) => {
        createRunCalls += 1;
        expect(params).toBeUndefined();
        return run;
      },
      runById: async (runId: string) => ({ runId, status: "success" }),
    };
    const mastra = {
      getWorkflow: () => workflow,
    } as unknown as MastraClient;
    const events: Array<{ workflowId: string; type: string }> = [];

    const result = await streamWorkflowRun(mastra, "daily-briefing", { topic: "audit" }, (event) =>
      events.push({ workflowId: event.workflowId, type: event.type }),
    );

    expect(createRunCalls).toBe(1);
    expect(streamCalls).toBe(1);
    expect(result).toMatchObject({
      runId: "run-1",
      workflowId: "daily-briefing",
      status: "success",
    });
    expect(events).toEqual([{ workflowId: "daily-briefing", type: "workflow-step-start" }]);
  });
});
