import { describe, expect, test } from "bun:test";
import { OmniClient, listWorkflowSummaries } from "../src/index.ts";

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
});
