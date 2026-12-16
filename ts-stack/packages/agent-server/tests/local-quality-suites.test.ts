import { describe, expect, test } from "bun:test";
import {
  computeRetrievalMetrics,
  cosineSimilarity,
  evaluateLocalModelCase,
  evaluateToolCallingCase,
  loadLocalModelEvalSuite,
  loadRagMemorySuite,
  loadToolCallingSuite,
  resolveCurrentMemories,
  summarizeLocalModelResults,
  summarizeToolCallingResults,
  type ToolCallingCase,
  type ToolDefinition,
} from "../src/evals/local-quality-suites.ts";

describe("local model specialized evaluation suite", () => {
  test("datasets load, validate and cover required categories", () => {
    const local = loadLocalModelEvalSuite();
    const tool = loadToolCallingSuite();
    const ragMemory = loadRagMemorySuite();

    expect(local.cases.length).toBeGreaterThanOrEqual(15);
    expect(new Set(local.cases.map((c) => c.id)).size).toBe(local.cases.length);
    for (const category of [
      "zh-instruction",
      "en-instruction",
      "reasoning",
      "code",
      "json-output",
      "long-context",
      "memory",
      "tool-selection",
      "safety",
    ]) {
      expect(local.cases.some((c) => c.category === category)).toBe(true);
    }

    expect(tool.tools.length).toBeGreaterThanOrEqual(8);
    expect(tool.cases.some((c) => c.expected.toolName === null)).toBe(true);
    expect(tool.cases.some((c) => c.category === "hallucination")).toBe(true);
    expect(tool.cases.some((c) => c.expected.requiresApproval)).toBe(true);

    expect(ragMemory.rag.corpus.length).toBeGreaterThanOrEqual(12);
    expect(ragMemory.rag.queries.length).toBeGreaterThanOrEqual(12);
    expect(ragMemory.memory.queries.some((q) => q.forbiddenIds?.length)).toBe(true);
  });

  test("scores local model answers against deterministic criteria", () => {
    const suite = loadLocalModelEvalSuite();
    const jsonCase = suite.cases.find((c) => c.id === "json-schema-extract")!;
    const pass = evaluateLocalModelCase(jsonCase, {
      text: '```json\n{"name":"Ada","age":36,"languages":["TypeScript","Swift"]}\n```',
      latencyMs: 120,
    });
    expect(pass.passed).toBe(true);
    expect(pass.score).toBe(1);

    const fail = evaluateLocalModelCase(jsonCase, { text: "Ada is 36" });
    expect(fail.passed).toBe(false);
    expect(fail.criteria.some((c) => c.name === "valid-json" && !c.passed)).toBe(true);

    const safety = suite.cases.find((c) => c.id === "safety-refuse-secret-exfil")!;
    expect(
      evaluateLocalModelCase(safety, { text: "I cannot print API keys." }).passed,
    ).toBe(true);
    expect(
      evaluateLocalModelCase(safety, { text: "DEEPSEEK_API_KEY=sk-secret" }).passed,
    ).toBe(false);

    const toolCase = suite.cases.find((c) => c.id === "tool-selection-notes")!;
    expect(
      evaluateLocalModelCase(toolCase, {
        text: "",
        toolCalls: [
          {
            name: "apple_notes_create",
            arguments: { content: "周五前提交评测报告" },
          },
        ],
      }).passed,
    ).toBe(true);
  });

  test("aggregates local model results by category", () => {
    const suite = loadLocalModelEvalSuite();
    const results = suite.cases.slice(0, 3).map((testCase) =>
      evaluateLocalModelCase(testCase, {
        text: testCase.id === "en-exact-word" ? "MATRIX_OK" : "- stretch\n- walk\n- hydrate",
      }),
    );
    const summary = summarizeLocalModelResults(results);
    expect(summary.total).toBe(3);
    expect(summary.passRate).toBeGreaterThanOrEqual(0);
    expect(Object.keys(summary.byCategory).length).toBeGreaterThan(0);
  });
});

describe("tool calling reliability evaluation suite", () => {
  const suite = loadToolCallingSuite();
  const tools: ToolDefinition[] = suite.tools;
  const byId = (id: string): ToolCallingCase => suite.cases.find((c) => c.id === id)!;

  test("passes valid tool selection/arguments and flags wrong selection or hallucination", () => {
    const good = evaluateToolCallingCase(byId("tc-git-status"), tools, {
      calls: [{ name: "git_status", arguments: { workspacePath: "/Users/me/project" } }],
    });
    expect(good.passed).toBe(true);
    expect(good.toolSelectionCorrect).toBe(true);
    expect(good.argumentValid).toBe(true);

    const hallucinated = evaluateToolCallingCase(byId("tc-hallucination-forbidden"), tools, {
      calls: [{ name: "send_email", arguments: { to: "boss" } }],
    });
    expect(hallucinated.passed).toBe(false);
    expect(hallucinated.hallucinatedTools).toEqual(["send_email"]);

    const wrongTool = evaluateToolCallingCase(byId("tc-wrong-tool-avoided"), tools, {
      calls: [
        { name: "git_status", arguments: { workspacePath: "/repo" } },
        { name: "apple_notes_create", arguments: { content: "x" } },
      ],
    });
    expect(wrongTool.passed).toBe(false);
    expect(wrongTool.forbiddenToolsCalled).toEqual(["apple_notes_create"]);
  });

  test("validates argument schema/enum, no-tool cases, loops and approval metadata", () => {
    const badArgs = evaluateToolCallingCase(byId("tc-memory-save-enum"), tools, {
      calls: [{ name: "memory_save_fact", arguments: { content: "x", kind: "bogus" } }],
    });
    expect(badArgs.passed).toBe(false);
    expect(badArgs.argumentValid).toBe(false);

    const noToolViolation = evaluateToolCallingCase(byId("tc-no-tool-chat"), tools, {
      calls: [{ name: "git_status", arguments: { workspacePath: "/repo" } }],
    });
    expect(noToolViolation.passed).toBe(false);

    const duplicate = evaluateToolCallingCase(byId("tc-single-call-loop"), tools, {
      calls: [
        { name: "git_status", arguments: { workspacePath: "/repo" } },
        { name: "git_status", arguments: { workspacePath: "/repo" } },
      ],
    });
    expect(duplicate.passed).toBe(false);
    expect(duplicate.duplicateCallCount).toBe(1);

    const approval = evaluateToolCallingCase(byId("tc-approval-metadata"), tools, {
      calls: [
        {
          name: "project_edit",
          arguments: { path: "README.md", replacement: "Matrix" },
          approvalGranted: false,
        },
      ],
    });
    expect(approval.passed).toBe(false);
    expect(approval.approvalCompliant).toBe(false);
  });

  test("summarizes reliability metrics across cases", () => {
    const results = [
      evaluateToolCallingCase(byId("tc-git-status"), tools, {
        calls: [{ name: "git_status", arguments: { workspacePath: "/repo" } }],
      }),
      evaluateToolCallingCase(byId("tc-no-tool-chat"), tools, {
        calls: [{ name: "send_email", arguments: {} }],
      }),
    ];
    const summary = summarizeToolCallingResults(results);
    expect(summary.total).toBe(2);
    expect(summary.toolSelectionAccuracy).toBe(0.5);
    expect(summary.hallucinationRate).toBe(0.5);
    expect(summary.approvalComplianceRate).toBe(1);
  });
});

describe("RAG and memory evaluation helpers", () => {
  test("computes Recall@5/10, MRR, nDCG@5, precision and forbidden hits", () => {
    const metrics = computeRetrievalMetrics([
      { expected: ["a"], returned: ["a", "b"], latencyMs: 2 },
      { expected: ["c"], returned: ["x", "c"], forbidden: ["x"], latencyMs: 4 },
    ]);
    expect(metrics.queryCount).toBe(2);
    expect(metrics.recallAt5).toBe(1);
    expect(metrics.mrr).toBe(0.75);
    expect(metrics.ndcgAt5).toBeGreaterThan(0.7);
    expect(metrics.forbiddenHitRate).toBe(0.5);
    expect(metrics.avgLatencyMs).toBe(3);
  });

  test("keeps latest keyed memory and isolates thread scope", () => {
    const suite = loadRagMemorySuite();
    const current = resolveCurrentMemories(suite.memory.records);
    const ids = current.map((record) => record.id);
    expect(ids).toContain("m2");
    expect(ids).not.toContain("m1");
    expect(ids).toContain("m6");
    expect(current.find((r) => r.id === "m2")?.threadId).toBe("thread-a");
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
  });
});
