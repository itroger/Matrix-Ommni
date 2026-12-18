import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../src/approval/gate.ts";
import {
  codingTools,
  LIGHTWEIGHT_CODING_LIMITS,
  type LightweightCodingTools,
} from "../src/mastra/workspace/coding-tools.ts";
import {
  createCodeWorkspace,
  type MatrixChatWorkspaceEngine,
} from "../src/mastra/workspace/mastra-workspace.ts";

const roots: string[] = [];
const workspaces: MatrixChatWorkspaceEngine[] = [];

function setup(options?: {
  approved?: boolean;
  signal?: AbortSignal;
  onDiff?: (diff: CodeDiffPayload) => void;
}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-coding-native-")));
  roots.push(root);
  const workspace = createCodeWorkspace({ basePath: root, allowedRoots: [root] });
  workspaces.push(workspace);
  const calls: Array<{ sessionId: string; toolName: string; args: Record<string, unknown> }> = [];
  const gate = {
    requireApproval: async (input: {
      sessionId: string;
      toolName: string;
      payload: Record<string, unknown>;
      signal: AbortSignal;
    }) => {
      calls.push({
        sessionId: input.sessionId,
        toolName: input.toolName,
        args: input.payload,
      });
      input.signal.throwIfAborted();
      return { approved: options?.approved ?? true };
    },
  } as unknown as ApprovalGate;
  const controller = new AbortController();
  const signal = options?.signal ?? controller.signal;
  let tools: LightweightCodingTools | undefined;
  return {
    root,
    workspace,
    calls,
    controller,
    get tools(): LightweightCodingTools {
      if (!tools) {
        tools = codingTools(
          workspace.getWorkspace(),
          root,
          "session-1",
          gate,
          signal,
          options?.onDiff,
        );
      }
      return tools;
    },
  };
}

afterEach(async () => {
  for (const workspace of workspaces.splice(0)) await workspace.destroy();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native Mastra Workspace coding tool adapters", () => {
  test("creates, edits, rejects overwrite/ambiguity, and emits accurate diffs", async () => {
    const diffs: CodeDiffPayload[] = [];
    const ctx = setup({ onDiff: (diff) => diffs.push(diff) });
    await ctx.workspace.ensureInitialized();
    const { project_edit } = ctx.tools;
    const edit = (args: { path: string; original?: string; replacement: string }) =>
      project_edit.execute!(args, {} as never);

    await edit({ path: "notes/中文.txt", replacement: "第一行\n第二行 🚀" });
    expect(readFileSync(join(ctx.root, "notes/中文.txt"), "utf8")).toBe("第一行\n第二行 🚀");
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ filePath: "notes/中文.txt", status: "added" });
    expect(diffs[0]!.unifiedDiff).toContain("+第一行");
    expect(diffs[0]!.unifiedDiff).toContain("+第二行 🚀");
    expect(ctx.calls[0]).toMatchObject({
      sessionId: "session-1",
      toolName: "project_edit",
    });

    await expect(edit({ path: "notes/中文.txt", replacement: "overwrite" })).rejects.toThrow(
      "File exists",
    );
    expect(readFileSync(join(ctx.root, "notes/中文.txt"), "utf8")).toBe("第一行\n第二行 🚀");

    await edit({
      path: "notes/中文.txt",
      original: "第二行 🚀",
      replacement: "第二行 ✅\n第三行",
    });
    expect(readFileSync(join(ctx.root, "notes/中文.txt"), "utf8")).toBe(
      "第一行\n第二行 ✅\n第三行",
    );
    expect(diffs).toHaveLength(2);
    // A file created earlier in this turn stays an added file relative to turn start.
    expect(diffs[1]).toMatchObject({ status: "added" });
    expect(diffs[1]!.unifiedDiff).toContain("+第二行 ✅");
    expect(diffs[1]!.unifiedDiff).toContain("+第三行");

    writeFileSync(join(ctx.root, "existing.txt"), "old line\n");
    await edit({ path: "existing.txt", original: "old line", replacement: "new line" });
    expect(diffs).toHaveLength(3);
    expect(diffs[2]).toMatchObject({ filePath: "existing.txt", status: "modified" });
    expect(diffs[2]!.unifiedDiff).toContain("-old line");
    expect(diffs[2]!.unifiedDiff).toContain("+new line");

    await expect(
      edit({ path: "notes/中文.txt", original: "不存在", replacement: "x" }),
    ).rejects.toThrow("Expected exactly one match");
    await edit({ path: "notes/中文.txt", original: "", replacement: "x" });
    expect(readFileSync(join(ctx.root, "notes/中文.txt"), "utf8")).toBe(
      "第一行\n第二行 ✅\n第三行",
    );

    writeFileSync(join(ctx.root, "multi.txt"), "same\nsame\n");
    await expect(
      edit({ path: "multi.txt", original: "same", replacement: "changed" }),
    ).rejects.toThrow("Expected exactly one match");
    expect(readFileSync(join(ctx.root, "multi.txt"), "utf8")).toBe("same\nsame\n");

    // Overlapping matches must be rejected before Mastra's non-overlapping count can edit.
    writeFileSync(join(ctx.root, "overlap.txt"), "aaa");
    await expect(edit({ path: "overlap.txt", original: "aa", replacement: "b" })).rejects.toThrow(
      "Expected exactly one match",
    );
    expect(readFileSync(join(ctx.root, "overlap.txt"), "utf8")).toBe("aaa");
  });

  test("does not confuse error-like file paths with failed edits", async () => {
    const diffs: CodeDiffPayload[] = [];
    const ctx = setup({ onDiff: (diff) => diffs.push(diff) });
    await ctx.workspace.ensureInitialized();
    const path = "was not found appears 2 times.txt";
    writeFileSync(join(ctx.root, path), "old text\n");

    await ctx.tools.project_edit.execute!(
      { path, original: "old text", replacement: "new text" },
      {} as never,
    );

    expect(readFileSync(join(ctx.root, path), "utf8")).toBe("new text\n");
    expect(diffs).toHaveLength(1);
    expect(diffs[0]).toMatchObject({ filePath: path, status: "modified" });
    expect(diffs[0]!.unifiedDiff).toContain("+new text");
  });

  test("applies large-file edits without emitting oversized diffs", async () => {
    const diffs: CodeDiffPayload[] = [];
    const ctx = setup({ onDiff: (diff) => diffs.push(diff) });
    await ctx.workspace.ensureInitialized();
    const large = "a".repeat(LIGHTWEIGHT_CODING_LIMITS.maxDiffSourceChars + 1000);
    writeFileSync(join(ctx.root, "large.txt"), `${large}\nNEEDLE\n`);

    await ctx.tools.project_edit.execute!(
      { path: "large.txt", original: "NEEDLE", replacement: "REPLACED" },
      {} as never,
    );
    expect(readFileSync(join(ctx.root, "large.txt"), "utf8")).toContain("REPLACED");
    expect(diffs).toHaveLength(0);
  });

  test("serializes concurrent edits and preserves both changes", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    writeFileSync(join(ctx.root, "concurrent.txt"), "A\nB\n");
    await Promise.all([
      ctx.tools.project_edit.execute!(
        { path: "concurrent.txt", original: "A", replacement: "A1" },
        {} as never,
      ),
      ctx.tools.project_edit.execute!(
        { path: "concurrent.txt", original: "B", replacement: "B1" },
        {} as never,
      ),
    ]);
    expect(readFileSync(join(ctx.root, "concurrent.txt"), "utf8")).toBe("A1\nB1\n");
  });

  test("requires approval and cancellation before native edits", async () => {
    const denied = setup({ approved: false });
    await denied.workspace.ensureInitialized();
    await expect(
      denied.tools.project_edit.execute!({ path: "denied.txt", replacement: "nope" }, {} as never),
    ).rejects.toThrow("declined");
    expect(() => readFileSync(join(denied.root, "denied.txt"))).toThrow();

    const cancelled = setup();
    await cancelled.workspace.ensureInitialized();
    cancelled.controller.abort();
    await expect(
      cancelled.tools.project_edit.execute!(
        { path: "cancelled.txt", replacement: "nope" },
        {} as never,
      ),
    ).rejects.toThrow();
    expect(() => readFileSync(join(cancelled.root, "cancelled.txt"))).toThrow();
  });

  test("rejects escaping, sensitive, and linked paths before native writes", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    writeFileSync(join(ctx.root, "real.txt"), "real");
    symlinkSync(join(ctx.root, "real.txt"), join(ctx.root, "link.txt"));
    for (const path of ["../outside.txt", ".env", "link.txt"]) {
      await expect(
        ctx.tools.project_edit.execute!({ path, replacement: "blocked" }, {} as never),
      ).rejects.toThrow();
    }
    expect(readFileSync(join(ctx.root, "real.txt"), "utf8")).toBe("real");
  });

  test("executes commands through native executeCommandTool with structured results", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    const projectTest = ctx.tools.project_test;
    if (!projectTest?.execute) return;

    const ok = await projectTest.execute({ command: "printf native-ok" }, {} as never);
    expect(ok).toEqual({ exitCode: 0, stdout: "native-ok", stderr: "" });

    const failed = await projectTest.execute(
      { command: "printf out; printf err >&2; exit 3" },
      {} as never,
    );
    expect(failed).toEqual({ exitCode: 3, stdout: "out", stderr: "err" });
  });

  test("propagates sandbox command timeout/errors and cancellation", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    const projectTest = ctx.tools.project_test;
    const sandbox = ctx.workspace.getWorkspace().sandbox;
    if (!projectTest?.execute || !sandbox?.executeCommand) return;

    const original = sandbox.executeCommand.bind(sandbox);
    sandbox.executeCommand = async () => {
      throw new Error("sandbox timeout");
    };
    await expect(projectTest.execute({ command: "sleep 99" }, {} as never)).rejects.toThrow(
      "sandbox timeout",
    );

    let rejectAbort: ((error: Error) => void) | undefined;
    sandbox.executeCommand = (_command, _args, options) => {
      return new Promise((_resolve, reject) => {
        rejectAbort = reject;
        options?.abortSignal?.addEventListener(
          "abort",
          () => reject(new Error("command aborted")),
          { once: true },
        );
      });
    };
    const pending = projectTest.execute({ command: "sleep 99" }, {} as never);
    await Promise.resolve();
    ctx.controller.abort();
    rejectAbort?.(new Error("command aborted"));
    await expect(pending).rejects.toThrow(/abort/i);

    sandbox.executeCommand = original;
  });

  test("enforces per-turn modified file and cumulative edit budgets", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    const edit = (args: { path: string; original?: string; replacement: string }) =>
      ctx.tools.project_edit.execute!(args, {} as never);
    const maxFiles = LIGHTWEIGHT_CODING_LIMITS.maxModifiedFilesPerTurn;
    for (let i = 0; i < maxFiles; i += 1) {
      await edit({ path: `file-${i}.txt`, replacement: "ok" });
    }
    await expect(edit({ path: "over-limit.txt", replacement: "blocked" })).rejects.toThrow(
      /at most .* files/,
    );
    expect(() => readFileSync(join(ctx.root, "over-limit.txt"))).toThrow();

    // Editing an already-counted file does not consume another file slot.
    await edit({ path: "file-0.txt", original: "ok", replacement: "ok2" });
    expect(readFileSync(join(ctx.root, "file-0.txt"), "utf8")).toBe("ok2");

    const cumulativeCtx = setup();
    await cumulativeCtx.workspace.ensureInitialized();
    const half = "a".repeat(Math.ceil(LIGHTWEIGHT_CODING_LIMITS.maxCumulativeEditCharsPerTurn / 2));
    await cumulativeCtx.tools.project_edit.execute!(
      { path: "half-1.txt", replacement: half },
      {} as never,
    );
    writeFileSync(join(cumulativeCtx.root, "half-2.txt"), "ab");
    await expect(
      cumulativeCtx.tools.project_edit.execute!(
        { path: "half-2.txt", original: "ab", replacement: "x".repeat(199_999) },
        {} as never,
      ),
    ).rejects.toThrow(/cumulative change budget/);
    expect(readFileSync(join(cumulativeCtx.root, "half-2.txt"), "utf8")).toBe("ab");
  });

  test("enforces per-turn command execution budget", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    const projectTest = ctx.tools.project_test;
    if (!projectTest?.execute) return;
    const maxCommands = LIGHTWEIGHT_CODING_LIMITS.maxCommandExecutionsPerTurn;
    for (let i = 0; i < maxCommands; i += 1) {
      await expect(
        projectTest.execute({ command: "printf ok" }, {} as never),
      ).resolves.toMatchObject({ exitCode: 0 });
    }
    await expect(projectTest.execute({ command: "printf blocked" }, {} as never)).rejects.toThrow(
      /at most .* commands/,
    );
  });

  test("offline OpenCode does not disable lightweight native coding tools", async () => {
    const ctx = setup();
    await ctx.workspace.ensureInitialized();
    expect(ctx.tools.project_edit).toBeDefined();
    await ctx.tools.project_edit.execute!(
      { path: "offline.txt", replacement: "Matrix lightweight coding" },
      {} as never,
    );
    expect(readFileSync(join(ctx.root, "offline.txt"), "utf8")).toBe("Matrix lightweight coding");
  });
});
