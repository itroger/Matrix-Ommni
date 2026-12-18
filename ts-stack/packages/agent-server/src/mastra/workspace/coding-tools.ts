import { relative, sep } from "node:path";
import { createTool, ToolStream } from "@mastra/core/tools";
import {
  editFileTool,
  executeCommandTool,
  FileExistsError,
  LocalSandbox,
  type Workspace,
  type WorkspaceToolHooks,
  writeFileTool,
} from "@mastra/core/workspace";
import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import { createTwoFilesPatch } from "diff";
import { z } from "zod";
import type { ApprovalGate } from "../../approval/gate.ts";
import { checkedDirectory, checkedFile, withApprovedProjectWrite } from "./coding-policy.ts";
import { lspTool } from "./lsp.ts";
import { structureTool } from "./structure.ts";

/**
 * Explicit hard limits for Matrix's built-in lightweight coding tools so they
 * work cleanly without OpenCode while deliberately staying bounded:
 * - `project_edit`: Matrix-compatible adapter over Mastra Workspace native
 *   `editFileTool` / `writeFileTool` (keep the legacy tool id/schema and add
 *   Matrix approval, write lock, diff and SSE hooks; do NOT add a multi-file
 *   patch engine here).
 * - `project_test`: Matrix-compatible adapter over Mastra Workspace native
 *   `executeCommandTool` (keep the legacy `{command}` schema and return
 *   structured output; do NOT add a persistent shell/terminal agent).
 * Heavy multi-file refactors and autonomous diagnosis loops belong in OpenCode.
 */
export const LIGHTWEIGHT_CODING_LIMITS = {
  maxEditTextChars: 200_000,
  maxDiffSourceChars: 512_000,
  maxUnifiedDiffChars: 128_000,
  maxCommandChars: 4_096,
  commandTimeoutMs: 120_000,
  maxStdoutTailChars: 12_000,
  maxStderrTailChars: 4_000,
  /** Hard per-turn budgets for Mastra's bounded lightweight coding tools. */
  maxModifiedFilesPerTurn: 3,
  maxCumulativeEditCharsPerTurn: 400_000,
  maxCommandExecutionsPerTurn: 3,
} as const;

export type LightweightCodingTools = {
  project_structure: ReturnType<typeof structureTool>;
  project_lsp: ReturnType<typeof lspTool>;
  project_edit: ReturnType<typeof createTool>;
  project_test?: ReturnType<typeof createTool>;
};

/**
 * Native Workspace hooks configured on the Code workspace stay Matrix-owned so
 * every auto-injected native file tool passes the same path boundary check.
 */
export const READONLY_WORKSPACE_TOOL_NAMES = [
  "mastra_workspace_list_files",
  "mastra_workspace_read_file",
  "mastra_workspace_file_stat",
] as const;

export function codeWorkspaceToolHooks(root: string): WorkspaceToolHooks {
  return {
    beforeToolCall: ({ input, toolName, workspaceToolName }) => {
      const args = input as Record<string, unknown>;
      const path = args.path ?? args.filePath;
      if (typeof path !== "string") return;
      const name = workspaceToolName ?? toolName;
      if (name === "mastra_workspace_list_files") {
        checkedDirectory(root, path);
      } else {
        checkedFile(root, path);
      }
    },
  };
}

export function codingTools(
  workspace: Workspace,
  root: string,
  sessionId: string,
  gate: ApprovalGate,
  signal: AbortSignal,
  onDiff?: (diff: CodeDiffPayload) => void,
): LightweightCodingTools {
  const originals = new Map<string, { text: string; added: boolean }>();
  const modifiedFiles = new Set<string>();
  let cumulativeEditChars = 0;
  let commandExecutions = 0;
  let mutationChain: Promise<void> = Promise.resolve();
  const sandbox = workspace.sandbox;
  const filesystem = workspace.filesystem;
  if (!filesystem) throw new Error("Missing project filesystem");

  // Serialize the small per-turn mutation operations so concurrent tool calls
  // cannot bypass the file/change/command budgets or race native writes.
  const serializeMutation = <T>(run: () => Promise<T>): Promise<T> => {
    const next = mutationChain.then(run, run);
    mutationChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const toolContext = {
    workspace,
    abortSignal: signal,
  };

  return {
    project_structure: structureTool(root, signal),
    project_lsp: lspTool(root, signal),
    project_edit: createTool({
      id: "project_edit",
      description: `Lightweight single-file edit: create a UTF-8 file (omit original) or replace exactly one matching original substring. Read before editing. Bounded to ${LIGHTWEIGHT_CODING_LIMITS.maxModifiedFilesPerTurn} files, ${LIGHTWEIGHT_CODING_LIMITS.maxCumulativeEditCharsPerTurn} cumulative changed characters, and ${LIGHTWEIGHT_CODING_LIMITS.maxCommandExecutionsPerTurn} verification commands per turn. Use delegate_opencode for multi-file refactors or complex coding when OpenCode is available.`,
      inputSchema: z.object({
        path: z.string().min(1),
        original: z.string().min(1).max(LIGHTWEIGHT_CODING_LIMITS.maxEditTextChars).optional(),
        replacement: z.string().max(LIGHTWEIGHT_CODING_LIMITS.maxEditTextChars),
      }),
      execute: async (args) =>
        serializeMutation(async () => {
          const target = checkedFile(root, args.path);
          const pathKey = relative(root, target).split(sep).join("/");
          if (
            !modifiedFiles.has(pathKey) &&
            modifiedFiles.size >= LIGHTWEIGHT_CODING_LIMITS.maxModifiedFilesPerTurn
          ) {
            throw new Error(
              `Lightweight edit limit reached: at most ${LIGHTWEIGHT_CODING_LIMITS.maxModifiedFilesPerTurn} files can be modified per turn. Use delegate_opencode for multi-file refactoring when OpenCode is available.`,
            );
          }
          const changeCost = args.replacement.length + (args.original?.length ?? 0);
          if (
            cumulativeEditChars + changeCost >
            LIGHTWEIGHT_CODING_LIMITS.maxCumulativeEditCharsPerTurn
          ) {
            throw new Error(
              `Lightweight edit limit reached: cumulative change budget is ${LIGHTWEIGHT_CODING_LIMITS.maxCumulativeEditCharsPerTurn} characters per turn. Use delegate_opencode for complex coding when OpenCode is available.`,
            );
          }
          return withApprovedProjectWrite(
            {
              gate,
              sessionId,
              root,
              toolName: "project_edit",
              args,
              signal,
              validate: () => {
                checkedFile(root, args.path);
              },
            },
            async () => {
              let source = "";
              let content = args.replacement;
              const isCreate = args.original === undefined;
              let expectedContent = args.replacement;

              if (args.original === undefined) {
                try {
                  const output = await writeFileTool.execute?.(
                    { path: args.path, content: args.replacement, overwrite: false },
                    toolContext,
                  );
                  if (typeof output !== "string") throw new Error("File write failed");
                } catch (error) {
                  if (error instanceof FileExistsError) {
                    throw new Error("File exists; provide original text", { cause: error });
                  }
                  throw error;
                }
              } else {
                if (args.original.length === 0) {
                  throw new Error("Expected exactly one match");
                }
                const before = await filesystem.readFile(args.path, { encoding: "utf-8" });
                source = typeof before === "string" ? before : before.toString("utf8");
                const matchIndex = source.indexOf(args.original);
                if (matchIndex < 0 || matchIndex !== source.lastIndexOf(args.original)) {
                  throw new Error("Expected exactly one match");
                }
                expectedContent =
                  source.slice(0, matchIndex) +
                  args.replacement +
                  source.slice(matchIndex + args.original.length);
                signal.throwIfAborted();
                // Mastra's native editFileTool only returns a human-readable string
                // (success message with the path plus appended LSP diagnostics).
                // Never classify success from that text: paths/diagnostics can
                // contain words like "was not found" or "appears". Validate the
                // actual file content after the write instead.
                const output = await editFileTool.execute?.(
                  {
                    path: args.path,
                    old_string: args.original,
                    new_string: args.replacement,
                    replace_all: false,
                  },
                  toolContext,
                );
                if (typeof output !== "string") throw new Error("Edit failed");
              }

              const after = await filesystem.readFile(args.path, { encoding: "utf-8" });
              content = typeof after === "string" ? after : after.toString("utf8");
              if (content !== expectedContent) {
                throw new Error(
                  isCreate
                    ? "File write did not persist expected content"
                    : "Edit did not persist expected file content",
                );
              }
              if (
                onDiff &&
                source.length <= LIGHTWEIGHT_CODING_LIMITS.maxDiffSourceChars &&
                content.length <= LIGHTWEIGHT_CODING_LIMITS.maxDiffSourceChars
              ) {
                const original = originals.get(args.path) ?? { text: source, added: isCreate };
                originals.set(args.path, original);
                const unifiedDiff = createTwoFilesPatch(
                  "a/" + args.path,
                  "b/" + args.path,
                  original.text,
                  content,
                  "",
                  "",
                  { context: 3, timeout: 100 },
                );
                if (
                  unifiedDiff &&
                  unifiedDiff.length <= LIGHTWEIGHT_CODING_LIMITS.maxUnifiedDiffChars
                ) {
                  const lines = unifiedDiff.split("\n").slice(3);
                  onDiff({
                    filePath: args.path,
                    unifiedDiff,
                    originalContent: "",
                    modifiedContent: "",
                    status: original.added ? "added" : "modified",
                    additions: lines.filter((line) => line.startsWith("+")).length,
                    deletions: lines.filter((line) => line.startsWith("-")).length,
                  });
                }
              }
              modifiedFiles.add(pathKey);
              cumulativeEditChars += changeCost;
              return { updated: args.path };
            },
          );
        }),
    }),
    ...(sandbox instanceof LocalSandbox && sandbox.isolation !== "none" && sandbox.executeCommand
      ? {
          project_test: createTool({
            id: "project_test",
            description: `Run one bounded foreground build, test, or diagnostic command in the isolated project sandbox without networking. Bounded to ${LIGHTWEIGHT_CODING_LIMITS.maxCommandExecutionsPerTurn} commands per turn. Not for long-running servers, interactive shells, or autonomous test-fix loops (use delegate_opencode when OpenCode is available).`,
            inputSchema: z.object({
              command: z.string().min(1).max(LIGHTWEIGHT_CODING_LIMITS.maxCommandChars),
            }),
            execute: async (args) =>
              serializeMutation(async () => {
                if (commandExecutions >= LIGHTWEIGHT_CODING_LIMITS.maxCommandExecutionsPerTurn) {
                  throw new Error(
                    `Lightweight command limit reached: at most ${LIGHTWEIGHT_CODING_LIMITS.maxCommandExecutionsPerTurn} commands per turn. Use delegate_opencode for automatic diagnosis and iterative test-fix loops when OpenCode is available.`,
                  );
                }
                return withApprovedProjectWrite(
                  {
                    gate,
                    sessionId,
                    root,
                    toolName: "project_test",
                    args,
                    signal,
                  },
                  async () => {
                    commandExecutions += 1;
                    let stdout = "";
                    let stderr = "";
                    let exitCode = -1;
                    let executionError: string | undefined;
                    const writer = new ToolStream(
                      {
                        prefix: "tool",
                        callId: "project_test",
                        name: "project_test",
                        runId: "project_test",
                      },
                      async (chunk) => {
                        const record = chunk as { type?: unknown; data?: Record<string, unknown> };
                        const data = record.data;
                        if (
                          record.type === "data-sandbox-stdout" &&
                          typeof data?.output === "string"
                        ) {
                          stdout = (stdout + data.output).slice(
                            -LIGHTWEIGHT_CODING_LIMITS.maxStdoutTailChars,
                          );
                        } else if (
                          record.type === "data-sandbox-stderr" &&
                          typeof data?.output === "string"
                        ) {
                          stderr = (stderr + data.output).slice(
                            -LIGHTWEIGHT_CODING_LIMITS.maxStderrTailChars,
                          );
                        } else if (record.type === "data-sandbox-exit") {
                          if (typeof data?.exitCode === "number") exitCode = data.exitCode;
                          if (typeof data?.error === "string") executionError = data.error;
                        }
                      },
                    );
                    await executeCommandTool.execute?.(
                      {
                        command: args.command,
                        cwd: root,
                        timeout: LIGHTWEIGHT_CODING_LIMITS.commandTimeoutMs / 1000,
                      },
                      { ...toolContext, writer },
                    );
                    signal.throwIfAborted();
                    if (executionError !== undefined) throw new Error(executionError);
                    return {
                      exitCode,
                      stdout: stdout.slice(-LIGHTWEIGHT_CODING_LIMITS.maxStdoutTailChars),
                      stderr: stderr.slice(-LIGHTWEIGHT_CODING_LIMITS.maxStderrTailChars),
                    };
                  },
                );
              }),
          }),
        }
      : {}),
  };
}
