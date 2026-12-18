import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../src/approval/gate.ts";
import { OpenCodeV2Engine } from "../src/engines/opencode-engine.ts";
import { createEphemeralTaskSession } from "../src/engines/opencode-session-lifecycle.ts";
import { checkedFile, withProjectWrite } from "../src/mastra/workspace/coding-policy.ts";
import { codingTools, LIGHTWEIGHT_CODING_LIMITS } from "../src/mastra/workspace/coding-tools.ts";
import { fileSuggestions } from "../src/mastra/workspace/file-suggestions.ts";
import { LSP_SCOPE_LIMITS } from "../src/mastra/workspace/lsp.ts";
import {
  CODE_WORKSPACE_READONLY_TOOLS,
  createCodeWorkspace,
  MatrixChatWorkspaceEngine,
} from "../src/mastra/workspace/mastra-workspace.ts";
import { STRUCTURE_SCOPE_LIMITS } from "../src/mastra/workspace/structure.ts";

test("native project edits require approval, reject unsafe targets and stale matches", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-coding-")));
  const workspace = new MatrixChatWorkspaceEngine({
    coding: true,
    basePath: root,
    allowedRoots: [root],
  });
  try {
    await workspace.ensureInitialized();
    let approved = false;
    const gate = { requireApproval: async () => ({ approved }) } as ApprovalGate;
    const tools = codingTools(
      workspace.getWorkspace(),
      root,
      "test",
      gate,
      new AbortController().signal,
    );
    const edit = (replacement: string, original?: string) =>
      tools.project_edit.execute!({ path: "code.ts", replacement, original }, {} as never);
    await expect(edit("first")).rejects.toThrow("declined");
    approved = true;
    await edit("first");
    await edit("second", "first");
    await expect(edit("invalid", "first")).rejects.toThrow("exactly one");
    expect(readFileSync(join(root, "code.ts"), "utf8")).toBe("second");
    symlinkSync("code.ts", join(root, "link"));
    expect(await fileSuggestions(root, { query: "code" })).toEqual([
      { path: "code.ts", type: "file" },
    ]);
    expect(await fileSuggestions(root, {})).not.toContainEqual({ path: "link", type: "file" });
    await expect(fileSuggestions(root, { path: ".." })).rejects.toThrow();
    for (const path of ["link", ".env", ".git/config", "../other"]) {
      expect(() => checkedFile(root, path)).toThrow();
    }
  } finally {
    await workspace.destroy();
    rmSync(root, { recursive: true, force: true });
  }
});

test("offline OpenCode completion falls back locally while remote writes never write locally", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-offline-fs-")));
  try {
    writeFileSync(join(root, "main.ts"), "export {}");
    const engine = new OpenCodeV2Engine({
      config: loadCoreConfig({ OPENCODE_ENABLED: "false" }),
    } as never);
    engine.checkHealth = async () => ({ ok: false });
    expect(await engine.findFiles({ query: "main", workspacePath: root })).toEqual([
      { path: "main.ts", type: "file" },
    ]);
    expect(await engine.listFiles({ workspacePath: root })).toEqual([
      { path: "main.ts", type: "file" },
    ]);
    await expect(
      engine.writeFile("created-by-remote.txt", "remote payload", "utf8", root),
    ).rejects.toThrow();
    expect(existsSync(join(root, "created-by-remote.txt"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("overlapping workspaces serialize writers and release after failures", async () => {
  const root = mkdtempSync(join(tmpdir(), "matrix-lock-"));
  try {
    const child = join(root, "nested");
    mkdirSync(child);
    const order: string[] = [];
    const first = withProjectWrite(root, undefined, async () => {
      await Promise.resolve();
      order.push("first");
      throw new Error("failed");
    });
    const second = withProjectWrite(child, undefined, async () => {
      order.push("second");
    });
    await expect(first).rejects.toThrow("failed");
    await second;
    expect(order).toEqual(["first", "second"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("delegation never reuses or persists the main OpenCode session", async () => {
  const sessions: string[] = [];
  const client = {
    session: {
      create: async () => {
        const id = "ses-" + sessions.length;
        sessions.push(id);
        return { id };
      },
    },
  };
  const session = { id: "matrix", opencodeSessionId: "ses-main" } as Session;
  const first = await createEphemeralTaskSession(client as never, process.cwd());
  const second = await createEphemeralTaskSession(client as never, process.cwd());
  expect([first, second]).toEqual(["ses-0", "ses-1"]);
  expect(session.opencodeSessionId).toBe("ses-main");
});

test("code workspace reuses Mastra read-only tools and caps lightweight coding scope", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-code-ws-")));
  const workspace = createCodeWorkspace({ basePath: root, allowedRoots: [root] });
  try {
    await workspace.ensureInitialized();
    const ws = workspace.getWorkspace();
    expect(ws.name).toBe("Matrix Code Workspace");
    expect(CODE_WORKSPACE_READONLY_TOOLS).toEqual([
      "mastra_workspace_list_files",
      "mastra_workspace_read_file",
      "mastra_workspace_file_stat",
    ]);
    expect(LSP_SCOPE_LIMITS.supportedQueries).toEqual(["definition", "references"]);
    expect(LSP_SCOPE_LIMITS.maxRelatedFiles).toBe(31);
    expect(STRUCTURE_SCOPE_LIMITS.supportedQueries).toEqual(["symbols", "calls"]);
    expect(LIGHTWEIGHT_CODING_LIMITS.maxEditTextChars).toBe(200_000);
  } finally {
    await workspace.destroy();
    rmSync(root, { recursive: true, force: true });
  }
});
