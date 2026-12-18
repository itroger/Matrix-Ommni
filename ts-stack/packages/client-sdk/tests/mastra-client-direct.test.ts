import { describe, expect, test } from "bun:test";
import type { MastraClient } from "@mastra/client-js";
import {
  cancelWorkflowRun,
  listWorkflowSummaries,
  OmniClient,
  resumeWorkflowRun,
  streamWorkflowRun,
} from "../src/index.ts";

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
            "daily-briefing": {
              name: "Daily Briefing",
              description: "Brief me",
              steps: {
                "approval-gate": {
                  suspendSchema: "{}",
                  resumeSchema: "{}",
                },
              },
              allSteps: {},
            },
            "workspace-audit": {
              name: "Workspace Audit",
              description: "Audit repo",
              steps: { "scan-structure": { id: "scan-structure" } },
              allSteps: {},
            },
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
      {
        id: "workspace-audit",
        name: "Workspace Audit",
        description: "Audit repo",
        supportsSuspendResume: false,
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

  test("getWorkflowRun maps official suspended state from run steps, not input payload", async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue({
          type: "workflow-step-suspended",
          payload: { stepId: "approval-gate", status: "suspended" },
          runId: "run-suspended",
        });
        controller.close();
      },
    });
    const run = {
      runId: "run-suspended",
      stream: async () => stream,
      resumeStream: async () => stream,
      cancel: async () => ({ message: "Workflow run canceled" }),
    };
    const workflow = {
      createRun: async () => run,
      runById: async (runId: string) => ({
        runId,
        status: "suspended",
        payload: { modelTier: "local", workspacePath: "/tmp/project" },
        activeStepsPath: { "running-step": [0] },
        suspendedPaths: { "approval-gate": [0] },
        steps: {
          "approval-gate": {
            status: "suspended",
            suspendPayload: {
              message: "Confirm write",
              suggestedTitle: "Briefing",
              briefingPreview: "# Preview",
            },
          },
          "running-step": { status: "running" },
        },
      }),
    };
    const mastra = {
      getWorkflow: () => workflow,
    } as unknown as MastraClient;

    const result = await streamWorkflowRun(mastra, "daily-briefing", { modelTier: "local" });

    expect(result.status).toBe("suspended");
    expect(result.suspendedSteps).toEqual([["approval-gate"]]);
    expect(result.suspendPayload).toEqual({
      message: "Confirm write",
      suggestedTitle: "Briefing",
      briefingPreview: "# Preview",
    });
  });

  test("completed and canceled runs preserve official status without stale suspend or failed mappings", async () => {
    const makeStream = () =>
      new ReadableStream({
        start(controller) {
          controller.close();
        },
      });
    const makeMastra = (runById: () => Promise<Record<string, unknown>>) =>
      ({
        getWorkflow: () => ({
          createRun: async () => ({
            runId: "run-1",
            stream: async () => makeStream(),
            resumeStream: async () => makeStream(),
            cancel: async () => ({ message: "Workflow run canceled" }),
          }),
          runById,
        }),
      }) as unknown as MastraClient;

    const completed = await streamWorkflowRun(
      makeMastra(async () => ({
        runId: "run-1",
        status: "success",
        result: { savedToNotes: true },
        steps: {
          "approval-gate": {
            status: "success",
            suspendPayload: { message: "stale suspend payload" },
          },
        },
      })),
      "daily-briefing",
    );
    expect(completed.status).toBe("success");
    expect(completed.suspendPayload).toBeUndefined();
    expect(completed.suspendedSteps).toBeUndefined();

    const canceled = await streamWorkflowRun(
      makeMastra(async () => ({ runId: "run-1", status: "canceled" })),
      "workspace-audit",
    );
    expect(canceled.status).toBe("canceled");

    await expect(
      streamWorkflowRun(
        makeMastra(async () => {
          throw new Error("run lookup failed");
        }),
        "workspace-audit",
      ),
    ).rejects.toThrow("run lookup failed");
  });

  test("AbortSignal aborts pending stream reads promptly and cancels the official run", async () => {
    let runCancelCalls = 0;
    let streamCancelCalls = 0;
    let runByIdCalls = 0;
    const stream = new ReadableStream({
      pull() {
        return new Promise<void>(() => {});
      },
      cancel() {
        streamCancelCalls += 1;
      },
    });
    const run = {
      runId: "run-abort",
      stream: async () => stream,
      resumeStream: async () => stream,
      cancel: async () => {
        runCancelCalls += 1;
        return { message: "Workflow run canceled" };
      },
    };
    const workflow = {
      createRun: async () => run,
      runById: async () => {
        runByIdCalls += 1;
        return { runId: "run-abort", status: "canceled" };
      },
    };
    const mastra = {
      getWorkflow: () => workflow,
    } as unknown as MastraClient;
    const controller = new AbortController();

    const pending = streamWorkflowRun(mastra, "daily-briefing", {}, undefined, controller.signal);
    await Bun.sleep(0);
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(runCancelCalls).toBe(1);
    expect(streamCancelCalls).toBeGreaterThanOrEqual(1);
    expect(runByIdCalls).toBe(0);
  });

  test("resume and cancel use official Run.resumeStream and Run.cancel methods", async () => {
    const calls: Array<unknown> = [];
    const stream = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    const run = {
      runId: "run-resume",
      stream: async () => stream,
      resumeStream: async (params: Record<string, unknown>) => {
        calls.push({ method: "resumeStream", params });
        return stream;
      },
      cancel: async () => {
        calls.push({ method: "cancel" });
        return { message: "Workflow run canceled" };
      },
    };
    const workflow = {
      createRun: async (params?: Record<string, unknown>) => {
        calls.push({ method: "createRun", params });
        return run;
      },
      runById: async (runId: string) => ({ runId, status: "success" }),
    };
    const mastra = {
      getWorkflow: () => workflow,
    } as unknown as MastraClient;

    const resumed = await resumeWorkflowRun(
      mastra,
      "daily-briefing",
      "run-resume",
      "approval-gate",
      { approved: true },
    );
    expect(resumed.status).toBe("success");
    expect(calls).toContainEqual({
      method: "createRun",
      params: { runId: "run-resume" },
    });
    expect(calls).toContainEqual({
      method: "resumeStream",
      params: { step: "approval-gate", resumeData: { approved: true } },
    });

    const canceled = await cancelWorkflowRun(mastra, "daily-briefing", "run-cancel");
    expect(canceled).toEqual({ message: "Workflow run canceled" });
    expect(calls).toContainEqual({
      method: "createRun",
      params: { runId: "run-cancel" },
    });
    expect(calls).toContainEqual({ method: "cancel" });
  });
});
