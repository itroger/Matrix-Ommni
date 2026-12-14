import { createTool } from "@mastra/core/tools";
import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import { createTwoFilesPatch } from "diff";
import { LocalSandbox, type Workspace } from "@mastra/core/workspace";
import { z } from "zod";
import type { ApprovalGate } from "../approval/gate.ts";
import { approveProjectAction, checkedFile, withProjectWrite } from "./coding-policy.ts";
import { structureTool } from "./structure.ts";
import { lspTool } from "./lsp.ts";

export function codingTools(workspace: Workspace, root: string, sessionId: string, gate: ApprovalGate,
  signal: AbortSignal, onDiff?: (diff: CodeDiffPayload) => void) {
  const originals = new Map<string, { text: string; added: boolean }>();
  const sandbox = workspace.sandbox;
  const filesystem = workspace.filesystem;
  if (!filesystem) throw new Error("Missing project filesystem");
  return {
    project_structure: structureTool(root, signal),
    project_lsp: lspTool(root, signal),
    project_edit: createTool({
      id: "project_edit",
      description: "Create a UTF-8 file (omit original), or replace exactly one matching original substring. Read before editing.",
      inputSchema: z.object({
        path: z.string().min(1),
        original: z.string().min(1).max(200000).optional(),
        replacement: z.string().max(200000),
      }),
      execute: async args => {
        checkedFile(root, args.path);
        await approveProjectAction(gate, sessionId, root, "project_edit", args, signal);
        return withProjectWrite(root, signal, async () => {
          checkedFile(root, args.path);
          let content = args.replacement;
          let source = "";
          if (args.original !== undefined) {
            source = String(await filesystem.readFile(args.path, { encoding: "utf-8" }));
            const index = source.indexOf(args.original);
            if (index < 0 || index !== source.lastIndexOf(args.original)) throw new Error("Expected exactly one match");
            content = source.slice(0, index) + args.replacement + source.slice(index + args.original.length);
          } else if (await filesystem.exists(args.path)) {
            throw new Error("File exists; provide original text");
          }
          signal.throwIfAborted();
          await filesystem.writeFile(args.path, content);
          if (onDiff && source.length <= 512000 && content.length <= 512000) {
            const original = originals.get(args.path) ?? { text: source, added: args.original === undefined };
            originals.set(args.path, original);
            const unifiedDiff = createTwoFilesPatch("a/" + args.path, "b/" + args.path,
              original.text, content, "", "", { context: 3, timeout: 100 });
            if (unifiedDiff && unifiedDiff.length <= 128000) {
              const lines = unifiedDiff.split("\n").slice(3);
              onDiff({
                filePath: args.path, unifiedDiff, originalContent: "", modifiedContent: "",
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
        description: "Run a foreground build, test or diagnostic command in the isolated project, without networking.",
        inputSchema: z.object({ command: z.string().min(1).max(4096) }),
        execute: async args => {
          await approveProjectAction(gate, sessionId, root, "project_test", args, signal);
          return withProjectWrite(root, signal, async () => {
            const result = await sandbox.executeCommand!(args.command, [], { abortSignal: signal, timeout: 120000 });
            return { exitCode: result.exitCode, stdout: result.stdout.slice(-12000), stderr: result.stderr.slice(-4000) };
          });
        },
      }),
    } : {}),
  };
}
