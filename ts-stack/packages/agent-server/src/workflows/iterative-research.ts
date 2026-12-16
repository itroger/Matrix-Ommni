import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { MemoryArchiveSubWorkflow } from "./memory-archive.ts";
import {
  ArchiveInputSchema,
  ArchiveOutputSchema,
  type ArchiveInput,
  type WorkflowRuntimeHelpers,
} from "./shared.ts";

/**
 * Workflow 3: Iterative Research
 * .then(plan queries) -> .foreach(gather evidence) -> .map -> .dowhile(refine) -> .branch(Nested | skip) -> .map
 */
export function createIterativeResearchWorkflow(
  runtime: WorkflowRuntimeHelpers,
  memoryArchiveSubWorkflow: MemoryArchiveSubWorkflow,
) {
  const researchInputSchema = z.object({
    topic: z.string().min(1).default("Matrix-AI 架构与近期工作进展"),
    queries: z.array(z.string().min(1)).max(6).optional(),
    modelTier: z.enum(["local", "cloud-fast"]).default("cloud-fast"),
    maxIterations: z.number().int().min(1).max(4).default(2),
    saveToMemory: z.boolean().default(true),
  });

  const queryTargetSchema = z.object({
    query: z.string(),
  });

  const queryEvidenceSchema = z.object({
    query: z.string(),
    snippets: z.array(z.string()),
  });

  const planQueriesStep = createStep({
    id: "plan-research-queries",
    description: "Expand research topic into sub-queries for concurrent evidence retrieval",
    inputSchema: researchInputSchema,
    outputSchema: z.array(queryTargetSchema),
    execute: async ({ inputData }) => {
      if (inputData.queries && inputData.queries.length > 0) {
        return inputData.queries
          .map((q) => ({ query: q.trim() }))
          .filter((q) => q.query.length > 0);
      }
      const topic = inputData.topic.trim();
      return [
        { query: topic },
        { query: `${topic} 架构 设计` },
        { query: `${topic} 风险 待办` },
      ];
    },
  });

  const gatherEvidenceStep = createStep({
    id: "gather-query-evidence",
    description: "Retrieve semantic memory snippets for a single sub-query",
    inputSchema: queryTargetSchema,
    outputSchema: queryEvidenceSchema,
    execute: async ({ inputData }) => {
      const hits = runtime.deps.memoryEngine
        ? await runtime.deps.memoryEngine
            .recallSemantic(inputData.query, { topK: 3, threshold: 0.05 })
            .catch(() => [])
        : [];

      const snippets = hits
        .map((h) => String((h as { content?: unknown }).content ?? "").slice(0, 300))
        .filter(Boolean);

      return {
        query: inputData.query,
        snippets,
      };
    },
  });

  const researchLoopSchema = z.object({
    topic: z.string(),
    modelTier: z.string(),
    evidenceMarkdown: z.string(),
    findingsCount: z.number().int(),
    reportMarkdown: z.string(),
    iteration: z.number().int(),
    maxIterations: z.number().int(),
    needsRefinement: z.boolean(),
    saveToMemory: z.boolean(),
  });

  const synthesizeResearchStep = createStep({
    id: "synthesize-research",
    description:
      "Synthesize and iteratively refine research brief while quality check requires refinement",
    inputSchema: researchLoopSchema,
    outputSchema: researchLoopSchema,
    execute: async ({ inputData }) => {
      const nextIteration = inputData.iteration + 1;
      const resolved = runtime.deps.modelRouter.resolve(
        inputData.modelTier as ModelTier,
        "chat",
      );

      const prompt = [
        `请围绕主题「${inputData.topic}」输出结构化中文 Markdown 研报（包含：核心结论、证据汇总、风险与行动建议）。`,
        inputData.reportMarkdown
          ? `请在第 ${nextIteration} 轮迭代中完善上一版草稿，补充结构与可执行建议：\n${inputData.reportMarkdown}`
          : "",
        inputData.evidenceMarkdown
          ? `检索到的相关记忆证据：\n${inputData.evidenceMarkdown}`
          : "当前记忆库暂无直接命中，请结合主题给出调研框架与建议。",
      ]
        .filter(Boolean)
        .join("\n\n");

      const text = await runtime.deps.modelRouter.executeWithGuard(
        resolved,
        "mastra:workflow:iterative-research",
        async () => runtime.generateText(resolved, prompt, 2048),
      );

      const reportMarkdown = text || `# ${inputData.topic}\n\n暂无研究结论。`;
      const needsRefinement = reportMarkdown.length < 80 || !reportMarkdown.includes("#");

      return {
        ...inputData,
        reportMarkdown,
        iteration: nextIteration,
        needsRefinement,
      };
    },
  });

  const skipResearchArchiveStep = createStep({
    id: "skip-research-archive",
    description: "Return research report without persisting to memory",
    inputSchema: ArchiveInputSchema,
    outputSchema: ArchiveOutputSchema,
    execute: async ({ inputData }) => ({
      savedToNotes: false,
      savedToMemory: false,
      title: inputData.title,
      markdown: inputData.markdown,
    }),
  });

  return createWorkflow({
    id: "iterative-research",
    description:
      "Expand topic into sub-queries, gather evidence with foreach, refine via dowhile loop, and conditionally archive via nested sub-workflow",
    inputSchema: researchInputSchema,
    outputSchema: z.object({
      topic: z.string(),
      reportMarkdown: z.string(),
      iterations: z.number().int(),
      findingsCount: z.number().int(),
      savedToMemory: z.boolean(),
    }),
  })
    .then(planQueriesStep)
    .foreach(gatherEvidenceStep, { concurrency: 3 })
    .map(async ({ inputData, getInitData }) => {
      const init = getInitData<z.infer<typeof researchInputSchema>>();
      const findingsCount = inputData.reduce((acc, item) => acc + item.snippets.length, 0);
      const evidenceMarkdown = inputData
        .map((item) =>
          item.snippets.length > 0
            ? `### ${item.query}\n${item.snippets.map((s) => `- ${s}`).join("\n")}`
            : "",
        )
        .filter(Boolean)
        .join("\n\n");

      return {
        topic: init?.topic ?? "Matrix-AI 架构与近期工作进展",
        modelTier: init?.modelTier ?? "cloud-fast",
        evidenceMarkdown,
        findingsCount,
        reportMarkdown: "",
        iteration: 0,
        maxIterations: init?.maxIterations ?? 2,
        needsRefinement: true,
        saveToMemory: init?.saveToMemory ?? true,
      };
    })
    .dowhile(
      synthesizeResearchStep,
      async ({ inputData }) =>
        inputData.needsRefinement && inputData.iteration < inputData.maxIterations,
    )
    .map(async ({ inputData }): Promise<ArchiveInput> => ({
      title: `Iterative Research: ${inputData.topic}`,
      markdown: inputData.reportMarkdown,
      saveToNotes: false,
      saveToMemory: inputData.saveToMemory,
      sourceMode: "chat",
      kind: "summary",
      workflowTag: "iterative-research",
    }))
    .branch([
      [async ({ inputData }) => inputData.saveToMemory, memoryArchiveSubWorkflow],
      [async ({ inputData }) => !inputData.saveToMemory, skipResearchArchiveStep],
    ])
    .map(async ({ inputData, getStepResult }) => {
      const loopRes = getStepResult(synthesizeResearchStep);
      const archived = inputData["memory-archive"] ?? inputData["skip-research-archive"];
      return {
        topic: loopRes.topic,
        reportMarkdown: archived?.markdown ?? loopRes.reportMarkdown,
        iterations: loopRes.iteration,
        findingsCount: loopRes.findingsCount,
        savedToMemory: archived?.savedToMemory ?? false,
      };
    })
    .commit();
}
