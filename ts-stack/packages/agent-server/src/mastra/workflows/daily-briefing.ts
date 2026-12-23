import { createStep, createWorkflow } from "@mastra/core/workflows/evented";
import { DEFAULT_MODEL_TIER, type ModelTier } from "@matrix-agent/shared-types";
import { z } from "zod";
import type { ContextCollectorSubWorkflow } from "./context-collector.ts";
import type { MemoryArchiveSubWorkflow } from "./memory-archive.ts";
import {
  type ArchiveInput,
  ArchiveInputSchema,
  ArchiveOutputSchema,
  type WorkflowRuntimeHelpers,
} from "./shared.ts";

/**
 * Workflow 1: Daily Briefing
 * Nested(parallel + map) -> .map -> .dountil -> suspend/resume -> .branch(Nested | skip) -> .map
 */
export function createDailyBriefingWorkflow(
  runtime: WorkflowRuntimeHelpers,
  contextCollectorSubWorkflow: ContextCollectorSubWorkflow,
  memoryArchiveSubWorkflow: MemoryArchiveSubWorkflow,
) {
  const draftLoopSchema = z.object({
    modelTier: z.string(),
    calendarSummary: z.string(),
    notesSummary: z.string(),
    workingMemory: z.string(),
    gitSummary: z.string(),
    suggestedTitle: z.string(),
    briefingMarkdown: z.string(),
    iteration: z.number().int(),
    maxIterations: z.number().int(),
    passedQuality: z.boolean(),
  });

  const draftBriefingStep = createStep({
    id: "draft-briefing",
    description: "Draft or refine structured Markdown daily briefing until quality gate passes",
    inputSchema: draftLoopSchema,
    outputSchema: draftLoopSchema,
    execute: async ({ inputData }) => {
      const nextIteration = inputData.iteration + 1;
      const resolved = runtime.deps.modelRouter.resolve(
        inputData.modelTier as ModelTier,
        "chat",
        undefined,
        { priority: "background-memory" },
      );
      const today = new Date().toISOString().slice(0, 10);
      const suggestedTitle = inputData.suggestedTitle || `Matrix 每日晨报 (${today})`;

      const refinementNote =
        nextIteration > 1 && inputData.briefingMarkdown
          ? `上一版草稿内容过短或缺少分节，请在此基础上补全结构化分节（今日重点、日程安排、项目进展、待办建议）：\n${inputData.briefingMarkdown}`
          : "";

      const prompt = [
        `请为我生成一份简洁、可执行的中文每日晨报（日期：${today}），使用清晰 Markdown 分节（今日重点、日程安排、项目进展、待办建议）。`,
        refinementNote,
        inputData.workingMemory ? `用户画像：\n${inputData.workingMemory}` : "",
        `今日日历数据：\n${inputData.calendarSummary}`,
        `最近 Apple Notes：\n${inputData.notesSummary}`,
        `工作区 Git 状态：\n${inputData.gitSummary}`,
      ]
        .filter(Boolean)
        .join("\n\n");

      const text = await runtime.generateText(resolved, prompt, 2048);

      const briefingMarkdown = text || `# ${suggestedTitle}\n\n暂无待办事项。`;
      const hasSections = briefingMarkdown.includes("#") || briefingMarkdown.includes("-");
      const passedQuality = briefingMarkdown.length >= 60 && hasSections;

      return {
        ...inputData,
        suggestedTitle,
        briefingMarkdown,
        iteration: nextIteration,
        passedQuality,
      };
    },
  });

  const approvalDecisionSchema = z.object({
    approved: z.boolean(),
    title: z.string(),
    markdown: z.string(),
    saveToNotes: z.boolean(),
    saveToMemory: z.boolean(),
    sourceMode: z.enum(["chat", "code"]),
    kind: z.enum(["summary", "code_context"]),
    workflowTag: z.string(),
    iterations: z.number().int(),
  });

  const approvalGateStep = createStep({
    id: "approval-gate",
    description: "Suspend for human approval before branching to archive sub-workflow",
    inputSchema: draftLoopSchema,
    outputSchema: approvalDecisionSchema,
    suspendSchema: z.object({
      message: z.string(),
      suggestedTitle: z.string(),
      briefingPreview: z.string(),
    }),
    resumeSchema: z.object({
      approved: z.boolean(),
      customTitle: z.string().optional(),
    }),
    execute: async ({ inputData, resumeData, suspend }) => {
      if (resumeData === undefined) {
        await suspend({
          message: "晨报已生成，是否确认写入 Apple Notes 并归档到长期记忆？",
          suggestedTitle: inputData.suggestedTitle,
          briefingPreview: inputData.briefingMarkdown,
        });
        return {
          approved: false,
          title: inputData.suggestedTitle,
          markdown: inputData.briefingMarkdown,
          saveToNotes: false,
          saveToMemory: false,
          sourceMode: "chat" as const,
          kind: "summary" as const,
          workflowTag: "daily-briefing",
          iterations: inputData.iteration,
        };
      }

      const approved = Boolean(resumeData.approved);
      const finalTitle = resumeData.customTitle?.trim() || inputData.suggestedTitle;
      return {
        approved,
        title: finalTitle,
        markdown: inputData.briefingMarkdown,
        saveToNotes: approved,
        saveToMemory: approved,
        sourceMode: "chat" as const,
        kind: "summary" as const,
        workflowTag: "daily-briefing",
        iterations: inputData.iteration,
      };
    },
  });

  const previewOnlyStep = createStep({
    id: "preview-only",
    description: "Return briefing preview without persisting to Apple Notes or Memory",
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
    id: "daily-briefing",
    description:
      "Generate a daily briefing via nested parallel context collection, dountil quality loop, human approval gate, and conditional archive branch",
    inputSchema: z.object({
      modelTier: z.enum(["local", "cloud-fast"]).default(DEFAULT_MODEL_TIER),
      workspacePath: z.string().optional(),
      maxIterations: z.number().int().min(1).max(4).optional(),
    }),
    outputSchema: z.object({
      savedToNotes: z.boolean(),
      savedToMemory: z.boolean(),
      title: z.string(),
      briefingMarkdown: z.string(),
      iterations: z.number().int(),
      approved: z.boolean(),
    }),
  })
    .then(contextCollectorSubWorkflow)
    .map(async ({ inputData }) => ({
      modelTier: inputData.modelTier,
      calendarSummary: inputData.calendarSummary,
      notesSummary: inputData.notesSummary,
      workingMemory: inputData.workingMemory,
      gitSummary: inputData.gitSummary,
      suggestedTitle: `Matrix 每日晨报 (${new Date().toISOString().slice(0, 10)})`,
      briefingMarkdown: "",
      iteration: 0,
      maxIterations: inputData.maxIterations,
      passedQuality: false,
    }))
    .dountil(
      draftBriefingStep,
      async ({ inputData }) =>
        inputData.passedQuality || inputData.iteration >= inputData.maxIterations,
    )
    .then(approvalGateStep)
    .map(
      async ({ inputData }): Promise<ArchiveInput> => ({
        title: inputData.title,
        markdown: inputData.markdown,
        saveToNotes: inputData.saveToNotes,
        saveToMemory: inputData.saveToMemory,
        sourceMode: inputData.sourceMode,
        kind: inputData.kind,
        workflowTag: inputData.workflowTag,
      }),
    )
    .branch([
      [
        async ({ inputData }) => inputData.saveToNotes || inputData.saveToMemory,
        memoryArchiveSubWorkflow,
      ],
      [async ({ inputData }) => !inputData.saveToNotes && !inputData.saveToMemory, previewOnlyStep],
    ])
    .map(async ({ inputData, getStepResult }) => {
      const decision = getStepResult(approvalGateStep);
      const archived = inputData["memory-archive"] ?? inputData["preview-only"];
      return {
        savedToNotes: archived?.savedToNotes ?? false,
        savedToMemory: archived?.savedToMemory ?? false,
        title: archived?.title ?? decision?.title ?? "",
        briefingMarkdown: archived?.markdown ?? decision?.markdown ?? "",
        iterations: decision?.iterations ?? 1,
        approved: decision?.approved ?? false,
      };
    })
    .commit();
}
