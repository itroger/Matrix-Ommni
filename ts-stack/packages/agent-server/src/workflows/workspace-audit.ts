import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { createStep, createWorkflow } from "@mastra/core/workflows";
import { z } from "zod";
import {
  assertPathInsideRoots,
  getAllowedWorkspaceRoots,
  isSensitiveFilePath,
} from "@matrix-agent/core-infra";
import type { ModelTier } from "@matrix-agent/shared-types";
import type { MemoryArchiveSubWorkflow } from "./memory-archive.ts";
import type { WorkflowRuntimeHelpers } from "./shared.ts";

/**
 * Workflow 2: Workspace Audit
 * .parallel -> .map -> .foreach -> .map -> .branch(deep | quick) -> .map -> Nested(archive) -> .map
 */
export function createWorkspaceAuditWorkflow(
  runtime: WorkflowRuntimeHelpers,
  memoryArchiveSubWorkflow: MemoryArchiveSubWorkflow,
) {
  const auditInputSchema = z.object({
    workspacePath: z.string().optional(),
    modelTier: z.enum(["local", "cloud-fast"]).default("cloud-fast"),
    auditMode: z.enum(["auto", "quick", "deep"]).optional(),
    maxModules: z.number().int().min(1).max(16).optional(),
  });

  const scanStructureStep = createStep({
    id: "scan-structure",
    description: "Scan workspace top-level entries",
    inputSchema: auditInputSchema,
    outputSchema: z.object({
      workspacePath: z.string(),
      topLevelEntries: z.array(z.string()),
    }),
    execute: async ({ inputData }) => {
      const ws = runtime.resolveWorkspace(inputData.workspacePath);
      const topLevelEntries = existsSync(ws)
        ? readdirSync(ws)
            .filter((n) => !n.startsWith(".") && n !== "node_modules")
            .slice(0, 40)
        : [];
      return { workspacePath: ws, topLevelEntries };
    },
  });

  const readReadmeStep = createStep({
    id: "read-readme",
    description: "Read repository README excerpt within workspace boundary",
    inputSchema: auditInputSchema,
    outputSchema: z.object({ readmeExcerpt: z.string() }),
    execute: async ({ inputData }) => {
      const ws = runtime.resolveWorkspace(inputData.workspacePath);
      const readmePath = resolve(ws, "README.md");
      let readmeExcerpt = "";
      if (existsSync(readmePath)) {
        const allowedRoots = getAllowedWorkspaceRoots(runtime.deps.config);
        try {
          assertPathInsideRoots(allowedRoots, readmePath);
          const realReadme = realpathSync(readmePath);
          if (!isSensitiveFilePath(readmePath) && !isSensitiveFilePath(realReadme)) {
            readmeExcerpt = readFileSync(realReadme, "utf8").slice(0, 3000);
          }
        } catch {
          // Skip unreadable or escaping symlink safely
        }
      }
      return { readmeExcerpt };
    },
  });

  const checkGitStep = createStep({
    id: "check-git-status",
    description: "Inspect repository Git status",
    inputSchema: auditInputSchema,
    outputSchema: z.object({ gitStatus: z.string(), hasDirtyChanges: z.boolean() }),
    execute: async ({ inputData }) => {
      const ws = runtime.resolveWorkspace(inputData.workspacePath);
      const gitRes = await runtime.deps.mcpHub
        .invokeTool("git.status", { workspacePath: ws })
        .catch((e) => ({ error: String(e) }));
      const serialized = JSON.stringify(gitRes).slice(0, 1500);
      const hasDirtyChanges =
        serialized.includes("modified") ||
        serialized.includes("untracked") ||
        serialized.includes("staged");
      return { gitStatus: serialized, hasDirtyChanges };
    },
  });

  const moduleTargetSchema = z.object({
    workspacePath: z.string(),
    entryName: z.string(),
  });

  const moduleInspectionSchema = z.object({
    entryName: z.string(),
    isDirectory: z.boolean(),
    childCount: z.number().int(),
    manifests: z.array(z.string()),
  });

  const inspectModuleStep = createStep({
    id: "inspect-module",
    description: "Inspect an individual top-level module directory or file",
    inputSchema: moduleTargetSchema,
    outputSchema: moduleInspectionSchema,
    execute: async ({ inputData }) => {
      const fullPath = resolve(inputData.workspacePath, inputData.entryName);
      const allowedRoots = getAllowedWorkspaceRoots(runtime.deps.config);
      try {
        assertPathInsideRoots(allowedRoots, fullPath);
        const stats = statSync(fullPath);
        if (!stats.isDirectory()) {
          return {
            entryName: inputData.entryName,
            isDirectory: false,
            childCount: 0,
            manifests: [],
          };
        }
        const children = readdirSync(fullPath).filter(
          (name) => !name.startsWith(".") && name !== "node_modules",
        );
        const manifestCandidates = new Set([
          "package.json",
          "Package.swift",
          "Cargo.toml",
          "pyproject.toml",
          "Dockerfile",
          "docker-compose.yml",
          "tsconfig.json",
        ]);
        const manifests = children.filter((c) => manifestCandidates.has(c));
        return {
          entryName: inputData.entryName,
          isDirectory: true,
          childCount: children.length,
          manifests,
        };
      } catch {
        return {
          entryName: inputData.entryName,
          isDirectory: false,
          childCount: 0,
          manifests: [],
        };
      }
    },
  });

  const auditBranchInputSchema = z.object({
    workspacePath: z.string(),
    modelTier: z.enum(["local", "cloud-fast"]),
    auditMode: z.enum(["quick", "deep"]),
    topLevelEntries: z.array(z.string()),
    gitStatus: z.string(),
    readmeExcerpt: z.string(),
    moduleSummaries: z.array(moduleInspectionSchema),
  });

  const auditReportSchema = z.object({
    workspacePath: z.string(),
    auditMode: z.enum(["quick", "deep"]),
    reportMarkdown: z.string(),
  });

  const deepAuditStep = createStep({
    id: "deep-audit-report",
    description: "Generate deep architecture, module breakdown, and risk audit report",
    inputSchema: auditBranchInputSchema,
    outputSchema: auditReportSchema,
    execute: async ({ inputData }) => {
      const resolved = runtime.deps.modelRouter.resolve(
        inputData.modelTier as ModelTier,
        "code",
      );
      const moduleLines = inputData.moduleSummaries
        .map(
          (m) =>
            `- ${m.entryName} (${m.isDirectory ? `目录, ${m.childCount} 项` : "文件"}${m.manifests.length ? `, 清单: ${m.manifests.join(", ")}` : ""})`,
        )
        .join("\n");

      const reportMarkdown = await runtime.deps.modelRouter.executeWithGuard(
        resolved,
        "mastra:workflow:workspace-audit:deep",
        async () =>
          runtime.generateText(
            resolved,
            [
              `请针对项目目录 ${inputData.workspacePath} 输出一份深度架构与健康度巡检报告（中文 Markdown，包含：模块结构评价、子模块清单分析、当前 Git 变更状态、潜在风险与优先级建议）。`,
              `顶层目录：${inputData.topLevelEntries.join(", ")}`,
              moduleLines ? `子模块扫描结果：\n${moduleLines}` : "",
              `Git 状态：${inputData.gitStatus}`,
              inputData.readmeExcerpt ? `README 摘录：\n${inputData.readmeExcerpt}` : "",
            ]
              .filter(Boolean)
              .join("\n\n"),
            2048,
          ),
      );

      return {
        workspacePath: inputData.workspacePath,
        auditMode: "deep" as const,
        reportMarkdown: reportMarkdown || `# Workspace Deep Audit (${inputData.workspacePath})`,
      };
    },
  });

  const quickAuditStep = createStep({
    id: "quick-audit-report",
    description: "Generate concise quick workspace health summary",
    inputSchema: auditBranchInputSchema,
    outputSchema: auditReportSchema,
    execute: async ({ inputData }) => {
      const resolved = runtime.deps.modelRouter.resolve(
        inputData.modelTier as ModelTier,
        "code",
      );
      const reportMarkdown = await runtime.deps.modelRouter.executeWithGuard(
        resolved,
        "mastra:workflow:workspace-audit:quick",
        async () =>
          runtime.generateText(
            resolved,
            [
              `请针对项目目录 ${inputData.workspacePath} 输出一份精炼的快速健康度摘要（中文 Markdown，包含：结构概览、Git 状态与下一步建议）。`,
              `顶层目录：${inputData.topLevelEntries.join(", ")}`,
              `Git 状态：${inputData.gitStatus}`,
            ].join("\n\n"),
            1024,
          ),
      );

      return {
        workspacePath: inputData.workspacePath,
        auditMode: "quick" as const,
        reportMarkdown: reportMarkdown || `# Workspace Quick Audit (${inputData.workspacePath})`,
      };
    },
  });

  return createWorkflow({
    id: "workspace-audit",
    description:
      "Inspect repository via parallel scanners, foreach module analysis, conditional deep/quick branch, and nested memory archive",
    inputSchema: auditInputSchema,
    outputSchema: z.object({
      workspacePath: z.string(),
      reportMarkdown: z.string(),
      auditMode: z.enum(["quick", "deep"]),
      savedToMemory: z.boolean(),
    }),
  })
    .parallel([scanStructureStep, readReadmeStep, checkGitStep])
    .map(async ({ inputData, getInitData }) => {
      const init = getInitData<z.infer<typeof auditInputSchema>>();
      const limit = init?.maxModules ?? 8;
      const ws = inputData["scan-structure"].workspacePath;
      const entries = inputData["scan-structure"].topLevelEntries.slice(0, limit);
      return entries.map((entryName) => ({ workspacePath: ws, entryName }));
    })
    .foreach(inspectModuleStep, { concurrency: 4 })
    .map(async ({ inputData, getStepResult, getInitData }) => {
      const init = getInitData<z.infer<typeof auditInputSchema>>();
      const structure = getStepResult(scanStructureStep);
      const readme = getStepResult(readReadmeStep);
      const git = getStepResult(checkGitStep);
      const requestedMode = init?.auditMode ?? "auto";
      const resolvedMode: "quick" | "deep" =
        requestedMode === "auto"
          ? git.hasDirtyChanges || inputData.length >= 3
            ? "deep"
            : "quick"
          : requestedMode;

      return {
        workspacePath: structure.workspacePath,
        modelTier: init?.modelTier ?? "cloud-fast",
        auditMode: resolvedMode,
        topLevelEntries: structure.topLevelEntries,
        gitStatus: git.gitStatus,
        readmeExcerpt: readme.readmeExcerpt,
        moduleSummaries: inputData,
      };
    })
    .branch([
      [async ({ inputData }) => inputData.auditMode === "deep", deepAuditStep],
      [async ({ inputData }) => inputData.auditMode === "quick", quickAuditStep],
    ])
    .map(async ({ inputData }) => {
      const report = inputData["deep-audit-report"] ?? inputData["quick-audit-report"];
      const ws = report?.workspacePath ?? "";
      const mode = report?.auditMode ?? "quick";
      return {
        title: `Workspace Audit (${ws}) [${mode}]`,
        markdown: report?.reportMarkdown ?? "",
        saveToNotes: false,
        saveToMemory: true,
        sourceMode: "code" as const,
        kind: "code_context" as const,
        workflowTag: "workspace-audit",
        metadata: { workspacePath: ws, auditMode: mode },
      };
    })
    .then(memoryArchiveSubWorkflow)
    .map(async ({ inputData, getStepResult }) => {
      const deep = getStepResult(deepAuditStep);
      const quick = getStepResult(quickAuditStep);
      const report = deep ?? quick;
      return {
        workspacePath: report?.workspacePath ?? "",
        reportMarkdown: inputData.markdown,
        auditMode: (report?.auditMode ?? "quick") as "quick" | "deep",
        savedToMemory: inputData.savedToMemory,
      };
    })
    .commit();
}
