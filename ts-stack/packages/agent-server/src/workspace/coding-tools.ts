import { createTool, ToolStream } from "@mastra/core/tools";
import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import { createTwoFilesPatch } from "diff";
import {
  editFileTool,
  executeCommandTool,
  FileExistsError,
  LocalSandbox,
  writeFileTool,
  type Workspace,
  type WorkspaceToolHooks,
} from "@mastra/core/workspace";
import { z } from "zod";
import type { ApprovalGate } from "../approval/gate.ts";
import { approveProjectAction, checkedFile, withProjectWrite } from "./coding-policy.ts";
import { structureTool } from "./structure.ts";
import { lspTool } from "./lsp.ts";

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
} as const;

/**
 * Count every occurrence including overlapping ones. Mastra's native
 * `editFileTool` uses non-overlapping counting, so an overlapping match such as
 * `"aa"` in `"aaa"` can look unique to it. Validate before delegating to the
 * native editor and keep the native tool for the actual write.
 */
export function countOccurrences(source: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let index = source.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = source.indexOf(needle, index + 1);
  }
  return count;
}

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
export function codeWorkspaceToolHooks(root: string): WorkspaceToolHooks {
  return {
    beforeToolCall: ({ input }) => {
      const args = input as Record<string, unknown>;
      const path = args.path ?? args.filePath;
      if (typeof path === "string" && path !== ".") checkedFile(root, path);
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
  const sandbox = workspace.sandbox;
  const filesystem = workspace.filesystem;
  if (!filesystem) throw new Error("Missing project filesystem");

  const toolContext = {
    workspace,
    abortSignal: signal,
  };

  return {
    project_structure: structureTool(root, signal),
    project_lsp: lspTool(root, signal),
    project_edit: createTool({
      id: "project_edit",
      description:
        "Lightweight single-file edit: create a UTF-8 file (omit original) or replace exactly one matching original substring. Read before editing. Prefer delegate_opencode for large multi-file refactors when available.",
      inputSchema: z.object({
        path: z.string().min(1),
        original: z.string().min(1).max(LIGHTWEIGHT_CODING_LIMITS.maxEditTextChars).optional(),
        replacement: z.string().max(LIGHTWEIGHT_CODING_LIMITS.maxEditTextChars),
      }),
      execute: async args => {
        checkedFile(root, args.path);
        await approveProjectAction(gate, sessionId, root, "project_edit", args, signal);
        return withProjectWrite(root, signal, async () => {
          checkedFile(root, args.path);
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
            if (countOccurrences(source, args.original) !== 1) {
              throw new Error("Expected exactly one match");
            }
            const matchIndex = source.indexOf(args.original);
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
            if (unifiedDiff && unifiedDiff.length <= LIGHTWEIGHT_CODING_LIMITS.maxUnifiedDiffChars) {
              const lines = unifiedDiff.split("\n").slice(3);
              onDiff({
                filePath: args.path,
                unifiedDiff,
                originalContent: "",
                modifiedContent: "",
                status: original.added ? "added" : "modified",
                additions: lines.filter(line => line.startsWith("+")).length,
                deletions: lines.filter(line => line.startsWith("-")).length,
              });
            }
          }
          return { updated: args.path };
        });
      },
    }),
    ...(sandbox instanceof LocalSandbox && sandbox.isolation !== "none" && sandbox.executeCommand ? {
      project_test: createTool({
        id: "project_test",
        description:
          "Run one bounded foreground build, test, or diagnostic command in the isolated project sandbox without networking. Not for long-running servers or interactive shells.",
        inputSchema: z.object({ command: z.string().min(1).max(LIGHTWEIGHT_CODING_LIMITS.maxCommandChars) }),
        execute: async args => {
          await approveProjectAction(gate, sessionId, root, "project_test", args, signal);
          return withProjectWrite(root, signal, async () => {
            let stdout = "";
            let stderr = "";
            let exitCode = -1;
            let executionError: string | undefined;
            const writer = new ToolStream(
              { prefix: "tool", callId: "project_test", name: "project_test", runId: "project_test" },
              async chunk => {
                const record = chunk as { type?: unknown; data?: Record<string, unknown> };
                const data = record.data;
                if (record.type === "data-sandbox-stdout" && typeof data?.output === "string") {
                  stdout = (stdout + data.output).slice(-LIGHTWEIGHT_CODING_LIMITS.maxStdoutTailChars);
                } else if (record.type === "data-sandbox-stderr" && typeof data?.output === "string") {
                  stderr = (stderr + data.output).slice(-LIGHTWEIGHT_CODING_LIMITS.maxStderrTailChars);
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
          });
        },
      }),
    } : {}),
  };
}
