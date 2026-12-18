import { afterEach, describe, expect, test } from "bun:test";
import {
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
import type { ResolvedModel } from "@matrix-agent/core-infra";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import { Hono } from "hono";
import type { ApprovalGate } from "../src/approval/gate.ts";
import { TurnDeadline } from "../src/engines/turn-deadline.ts";
import {
  checkedFile,
  withApprovedProjectWrite,
  withProjectWrite,
} from "../src/mastra/workspace/coding-policy.ts";
import { codeWorkspaceToolHooks, codingTools } from "../src/mastra/workspace/coding-tools.ts";
import {
  createCodeWorkspace,
  MatrixChatWorkspaceEngine,
} from "../src/mastra/workspace/mastra-workspace.ts";
import type { CodingExecutor } from "../src/opencode/execution/coding-executor.ts";
import { resolveOpenCodeWorkspace } from "../src/opencode/execution/execution.ts";
import { createDelegateOpenCodeTool } from "../src/opencode/tools/delegate.ts";
import { registerOpenCodeRoutes } from "../src/routes/opencode-routes.ts";
import type { EnqueueIntentOptions } from "../src/turns/turn-queue-types.ts";

const roots: string[] = [];
const engines: MatrixChatWorkspaceEngine[] = [];

function tempRoot(prefix = "matrix-entry-"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.destroy();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeSession(workspacePath: string | null): Session {
  const now = new Date().toISOString();
  return {
    id: "code-sess",
    mode: "code",
    title: "Code Session",
    workspacePath,
    mastraThreadId: null,
    opencodeSessionId: null,
    modelTier: "local",
    createdAt: now,
    updatedAt: now,
  };
}

function waitingGate(_controller: AbortController) {
  return {
    requireApproval: ({ signal }: { signal?: AbortSignal }) =>
      new Promise<{ approved: boolean }>((resolve) => {
        if (signal?.aborted) return resolve({ approved: false });
        signal?.addEventListener("abort", () => resolve({ approved: false }), { once: true });
      }),
  } as unknown as ApprovalGate;
}

describe("Mastra Workspace entrypoint hardening", () => {
  test("Chat and Code workspaces expose only Matrix-checked read-only native tools", async () => {
    const root = tempRoot();
    const chat = new MatrixChatWorkspaceEngine({ basePath: root, allowedRoots: [root] });
    engines.push(chat);
    const code = createCodeWorkspace({ basePath: root, allowedRoots: [root] });
    engines.push(code);
    await chat.ensureInitialized();
    await code.ensureInitialized();

    for (const engine of [chat, code]) {
      const config = engine.getWorkspace().getToolsConfig() as Record<string, unknown>;
      expect(config.enabled).toBe(false);
      expect(config.mastra_workspace_list_files).toEqual({ enabled: true });
      expect(config.mastra_workspace_read_file).toEqual({ enabled: true });
      expect(config.mastra_workspace_file_stat).toEqual({ enabled: true });
      for (const disabled of [
        "mastra_workspace_write_file",
        "mastra_workspace_edit_file",
        "mastra_workspace_delete",
        "mastra_workspace_mkdir",
        "mastra_workspace_apply_patch",
        "mastra_workspace_ast_edit",
        "mastra_workspace_execute_command",
        "mastra_workspace_kill_process",
      ]) {
        expect(config[disabled]).toBeUndefined();
      }
      expect(typeof config.hooks).toBe("object");
    }

    writeFileSync(join(root, "real.txt"), "ok");
    writeFileSync(join(root, ".env"), "SECRET=1");
    symlinkSync(join(root, "real.txt"), join(root, "link.txt"));
    const hooks = codeWorkspaceToolHooks(root);
    const before = hooks.beforeToolCall!;
    const call = (toolName: string, path: string) =>
      before({
        toolName: toolName.replace(/^mastra_workspace_/, "") as never,
        workspaceToolName: toolName as never,
        input: { path },
        context: {} as never,
      });
    expect(() => call("mastra_workspace_read_file", "real.txt")).not.toThrow();
    expect(() => call("mastra_workspace_list_files", ".")).not.toThrow();
    for (const [tool, path] of [
      ["mastra_workspace_read_file", ".env"],
      ["mastra_workspace_read_file", "link.txt"],
      ["mastra_workspace_read_file", "../outside.txt"],
      ["mastra_workspace_file_stat", ".git/config"],
      ["mastra_workspace_list_files", "../outside"],
    ] as const) {
      expect(() => call(tool, path)).toThrow();
    }
  });
});

describe("project write lock and approval unification", () => {
  test("waiting writer can be cancelled without taking the lock and later writes proceed", async () => {
    const root = tempRoot("matrix-lock-abort-");
    let releaseFirst!: () => void;
    const first = withProjectWrite(
      root,
      undefined,
      () =>
        new Promise<void>((resolve) => {
          releaseFirst = resolve;
        }),
    );
    let secondRan = false;
    const controller = new AbortController();
    const second = withProjectWrite(root, controller.signal, async () => {
      secondRan = true;
    });
    controller.abort(new Error("cancelled while waiting"));
    await expect(second).rejects.toThrow("cancelled while waiting");
    expect(secondRan).toBe(false);
    releaseFirst();
    await first;
    await expect(withProjectWrite(root, undefined, async () => "ok")).resolves.toBe("ok");
  });

  test("project_edit and project_test consistently reject denial, cancellation and timeout", async () => {
    const root = tempRoot("matrix-project-actions-");
    const workspace = createCodeWorkspace({ basePath: root, allowedRoots: [root] });
    engines.push(workspace);
    await workspace.ensureInitialized();

    const makeTools = (gate: ApprovalGate, signal: AbortSignal) =>
      codingTools(workspace.getWorkspace(), root, "sess", gate, signal);

    const denied = makeTools(
      { requireApproval: async () => ({ approved: false }) } as unknown as ApprovalGate,
      new AbortController().signal,
    );
    await expect(
      denied.project_edit.execute!({ path: "denied.txt", replacement: "no" }, {} as never),
    ).rejects.toThrow("declined");
    expect(() => readFileSync(join(root, "denied.txt"))).toThrow();

    const timeout = makeTools(
      {
        requireApproval: async () => {
          await Bun.sleep(10);
          return { approved: false };
        },
      } as unknown as ApprovalGate,
      new AbortController().signal,
    );
    await expect(
      timeout.project_edit.execute!({ path: "timeout.txt", replacement: "no" }, {} as never),
    ).rejects.toThrow("declined");
    expect(() => readFileSync(join(root, "timeout.txt"))).toThrow();

    const controller = new AbortController();
    const cancelled = makeTools(waitingGate(controller), controller.signal);
    const pending = cancelled.project_edit.execute!(
      { path: "cancelled.txt", replacement: "no" },
      {} as never,
    );
    await Bun.sleep(0);
    controller.abort(new Error("user cancelled"));
    await expect(pending).rejects.toThrow();
    expect(() => readFileSync(join(root, "cancelled.txt"))).toThrow();

    if (timeout.project_test) {
      const controller2 = new AbortController();
      const cancelledTest = makeTools(waitingGate(controller2), controller2.signal);
      const pendingTest = cancelledTest.project_test.execute!(
        { command: "printf no" },
        {} as never,
      );
      await Bun.sleep(0);
      controller2.abort(new Error("user cancelled"));
      await expect(pendingTest).rejects.toThrow();
    }
  });

  test("withApprovedProjectWrite validates again under the lock and fails closed without a gate", async () => {
    const root = tempRoot("matrix-approved-write-");
    writeFileSync(join(root, "keep.txt"), "original");
    await expect(
      withApprovedProjectWrite(
        {
          gate: undefined,
          sessionId: "s",
          root,
          toolName: "project_edit",
          args: {},
          signal: new AbortController().signal,
        },
        async () => "never",
      ),
    ).rejects.toThrow("Approval gate unavailable");

    let approvals = 0;
    let validated = 0;
    const result = await withApprovedProjectWrite(
      {
        gate: {
          requireApproval: async () => {
            approvals += 1;
            return { approved: true };
          },
        } as unknown as ApprovalGate,
        sessionId: "s",
        root,
        toolName: "project_edit",
        args: { path: "keep.txt" },
        signal: new AbortController().signal,
        validate: () => {
          validated += 1;
          checkedFile(root, "keep.txt");
        },
      },
      async () => {
        writeFileSync(join(root, "keep.txt"), "updated");
        return "ok";
      },
    );
    expect(result).toBe("ok");
    expect(approvals).toBe(1);
    expect(validated).toBe(2);
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("updated");

    await expect(
      withApprovedProjectWrite(
        {
          gate: {
            requireApproval: async () => ({ approved: true }),
          } as unknown as ApprovalGate,
          sessionId: "s",
          root,
          toolName: "project_edit",
          args: { path: ".env" },
          signal: new AbortController().signal,
          validate: () => checkedFile(root, ".env"),
        },
        async () => "never",
      ),
    ).rejects.toThrow();
  });
});

describe("OpenCode workspace/delegation boundaries", () => {
  test("resolveOpenCodeWorkspace uses the Matrix workspace allowlist and symlink guard", () => {
    const root = tempRoot("matrix-oc-ws-");
    const outside = tempRoot("matrix-oc-outside-");
    const config = loadCoreConfig({
      OMNI_WORKSPACE_ROOTS: root,
      OPENCODE_DEFAULT_WORKSPACE: root,
    });
    const session = makeSession(root);
    expect(resolveOpenCodeWorkspace(session, config)).toBe(root);
    expect(resolveOpenCodeWorkspace({ ...session, workspacePath: null }, config)).toBe(root);
    expect(() =>
      resolveOpenCodeWorkspace({ ...session, workspacePath: outside }, config),
    ).toThrow();
    symlinkSync(outside, join(root, "escape"), "dir");
    expect(() =>
      resolveOpenCodeWorkspace({ ...session, workspacePath: join(root, "escape") }, config),
    ).toThrow();
  });

  test("delegation rejects denial/cancel, times out, and serializes concurrent tasks", async () => {
    const root = tempRoot("matrix-delegate-");
    const resolvedModel: ResolvedModel = {
      provider: "deepseek",
      modelId: "deepseek/test",
      isLocal: false,
      model: {} as never,
    };
    const baseOptions = (signal: AbortSignal, gate: ApprovalGate, executor: CodingExecutor) => ({
      executor,
      approvalGate: gate,
      deadline: new TurnDeadline(60_000),
      signal,
      session: makeSession(root),
      workspaceRoot: root,
      platform: "web" as const,
      modelTier: "cloud-fast" as const,
      resolvedModel,
      assistantMessageId: "msg-1",
    });

    let called = 0;
    const executor: CodingExecutor = {
      id: "opencode",
      available: async () => true,
      execute: async () => {
        called += 1;
        return { ok: true, interrupted: false, text: "ok", truncated: false };
      },
      cancel: async () => {},
    };

    const deniedDeadline = new TurnDeadline(60_000);
    try {
      const tool = createDelegateOpenCodeTool(
        baseOptions(
          deniedDeadline.signal,
          {
            requireApproval: async () => {
              await Bun.sleep(5);
              return { approved: false };
            },
          } as unknown as ApprovalGate,
          executor,
        ),
      );
      const denied = await tool.execute!({ task: "refactor" }, {} as never);
      expect(denied).toMatchObject({ ok: false });
      expect(String((denied as { error?: string }).error)).toContain("declined");
      expect(called).toBe(0);
    } finally {
      deniedDeadline.dispose();
    }

    const cancelController = new AbortController();
    const cancelDeadline = new TurnDeadline(60_000);
    try {
      const tool = createDelegateOpenCodeTool(
        baseOptions(cancelController.signal, waitingGate(cancelController), executor),
      );
      const pending = tool.execute!({ task: "refactor" }, {} as never);
      await Bun.sleep(0);
      cancelController.abort(new Error("cancelled"));
      await expect(pending).rejects.toThrow();
      expect(called).toBe(0);
    } finally {
      cancelDeadline.dispose();
    }

    let active = 0;
    let maxActive = 0;
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const slowExecutor: CodingExecutor = {
      id: "opencode",
      available: async () => true,
      execute: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        started.resolve();
        await release.promise;
        active -= 1;
        return { ok: true, interrupted: false, text: "ok", truncated: false };
      },
      cancel: async () => {},
    };
    const gate = { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate;
    const deadline1 = new TurnDeadline(60_000);
    const deadline2 = new TurnDeadline(60_000);
    try {
      const toolA = createDelegateOpenCodeTool(baseOptions(deadline1.signal, gate, slowExecutor));
      const toolB = createDelegateOpenCodeTool(baseOptions(deadline2.signal, gate, slowExecutor));
      const first = toolA.execute!({ task: "a" }, {} as never);
      await started.promise;
      const second = toolB.execute!({ task: "b" }, {} as never);
      await Bun.sleep(10);
      expect(maxActive).toBe(1);
      release.resolve();
      await Promise.all([first, second]);
      expect(maxActive).toBe(1);
    } finally {
      deadline1.dispose();
      deadline2.dispose();
    }
  });
});

describe("OpenCode command/skill and file API routes", () => {
  function buildRouteApp(options: {
    gate: ApprovalGate;
    workspacePath?: string | null;
    configRoot?: string;
    writeFile?: (path: string) => Promise<{ path: string }>;
    listSkills?: () => Promise<Array<{ id: string; path: string }>>;
  }) {
    const session = makeSession(
      options.workspacePath === undefined ? "/tmp/missing" : options.workspacePath,
    );
    const configRoot = options.configRoot ?? options.workspacePath ?? "/tmp";
    const enqueued: unknown[] = [];
    const activated: unknown[] = [];
    const writes: string[] = [];
    const skillFiles: string[] = [];
    const store = {
      getSession: async (id: string) => (id === session.id ? session : null),
    };
    const turns = {
      beginMessageAdmission: () => ({ cancelled: false }),
      endMessageAdmission: () => {},
      waitForStopToSettle: async () => {},
      enqueueIntent: async (
        _session: Session,
        intent: unknown,
        _assistantMessageId?: string,
        enqueueOptions?: EnqueueIntentOptions,
      ) => {
        await enqueueOptions?.beforeAccept?.(new AbortController().signal);
        enqueued.push(intent);
        return { accepted: true, messageId: "msg-1" };
      },
    };
    const opencodeEngine = {
      activateSkill: async (_session: Session, input: unknown) => {
        activated.push(input);
        return { opencodeSessionId: "ses_remote_1" };
      },
      writeFile: async (path: string) => {
        writes.push(path);
        return options.writeFile?.(path) ?? { path: join(session.workspacePath ?? "", path) };
      },
      listSkills:
        options.listSkills ??
        (async () => [
          {
            id: "skill-1",
            path: join(session.workspacePath ?? "", ".opencode/skills/tdd/SKILL.md"),
          },
        ]),
      readSkillFile: async (_id: string, path: string) => {
        skillFiles.push(path);
        return { path, content: "ok", encoding: "utf8", sizeBytes: 2 };
      },
    };
    const app = new Hono();
    registerOpenCodeRoutes(app, "/api/mastra/matrix", {
      config: loadCoreConfig({
        OMNI_WORKSPACE_ROOTS: configRoot,
        OPENCODE_DEFAULT_WORKSPACE: configRoot,
      }),
      store: store as never,
      opencodeEngine: opencodeEngine as never,
      turns: turns as never,
      approvalGate: options.gate,
    });
    const post = (path: string, body: unknown, signal?: AbortSignal) =>
      app.request(`/api/mastra/matrix/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    return { app, post, enqueued, activated, writes, skillFiles };
  }

  test("command and skill routes require workspace authorization and one approval before enqueue", async () => {
    const root = tempRoot("matrix-route-command-");
    const approvals: Array<{ toolName: string }> = [];
    const gate = {
      requireApproval: async (input: { toolName: string }) => {
        approvals.push({ toolName: input.toolName });
        return { approved: true };
      },
    } as unknown as ApprovalGate;
    const harness = buildRouteApp({ gate, workspacePath: root });

    expect(
      (await harness.post("sessions/code-sess/command", { name: "review", platform: "web" }))
        .status,
    ).toBe(202);
    expect(harness.enqueued).toHaveLength(1);
    expect(approvals).toEqual([{ toolName: "opencode_command" }]);

    expect(
      (await harness.post("sessions/code-sess/skill", { id: "skill-1", resume: false })).status,
    ).toBe(200);
    expect(harness.activated).toHaveLength(1);
    expect(approvals).toHaveLength(2);
    expect(approvals[1]).toEqual({ toolName: "opencode_skill" });

    expect(
      (
        await harness.post("sessions/code-sess/skill", {
          id: "skill-1",
          resume: true,
          platform: "web",
        })
      ).status,
    ).toBe(202);
    expect(harness.enqueued).toHaveLength(2);
    expect(approvals).toHaveLength(3);
    expect(approvals[2]).toEqual({ toolName: "opencode_skill" });
  });

  test("command and skill routes return 403 on denial, timeout, cancellation, and invalid workspace", async () => {
    const root = tempRoot("matrix-route-deny-");
    const outside = tempRoot("matrix-route-outside-");

    const denied = buildRouteApp({
      gate: { requireApproval: async () => ({ approved: false }) } as unknown as ApprovalGate,
      workspacePath: root,
    });
    expect(
      (await denied.post("sessions/code-sess/command", { name: "review", platform: "web" })).status,
    ).toBe(403);
    expect(
      (await denied.post("sessions/code-sess/skill", { id: "skill-1", resume: false })).status,
    ).toBe(403);
    expect(
      (
        await denied.post("sessions/code-sess/skill", {
          id: "skill-1",
          resume: true,
          platform: "web",
        })
      ).status,
    ).toBe(403);
    expect(denied.enqueued).toHaveLength(0);
    expect(denied.activated).toHaveLength(0);

    const timedOut = buildRouteApp({
      gate: {
        requireApproval: async () => {
          await Bun.sleep(10);
          return { approved: false };
        },
      } as unknown as ApprovalGate,
      workspacePath: root,
    });
    expect(
      (await timedOut.post("sessions/code-sess/command", { name: "review", platform: "web" }))
        .status,
    ).toBe(403);
    expect(timedOut.enqueued).toHaveLength(0);

    const cancelled = buildRouteApp({
      gate: waitingGate(new AbortController()),
      workspacePath: root,
    });
    const controller2 = new AbortController();
    const pendingCancel = cancelled.post(
      "sessions/code-sess/command",
      { name: "review", platform: "web" },
      controller2.signal,
    );
    await Bun.sleep(0);
    controller2.abort(new Error("cancelled"));
    expect((await pendingCancel).status).toBe(403);
    expect(cancelled.enqueued).toHaveLength(0);

    let outsideApprovals = 0;
    const outsideSession = buildRouteApp({
      gate: {
        requireApproval: async () => {
          outsideApprovals += 1;
          return { approved: true };
        },
      } as unknown as ApprovalGate,
      workspacePath: outside,
      configRoot: root,
    });
    expect(
      (
        await outsideSession.post("sessions/code-sess/command", {
          name: "review",
          platform: "web",
        })
      ).status,
    ).toBe(403);
    expect(outsideSession.enqueued).toHaveLength(0);
    expect(outsideApprovals).toBe(0);
  });

  test("fs/write rejects denial/timeout/cancel, mismatched sessions, and serializes concurrent writes", async () => {
    const root = tempRoot("matrix-fs-write-");
    const other = tempRoot("matrix-fs-other-");
    const gate = { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate;
    const baseBody = {
      workspace: root,
      sessionId: "code-sess",
      path: "notes.txt",
      content: "hello",
      encoding: "utf8",
    };

    const timedOut = buildRouteApp({
      gate: {
        requireApproval: async () => {
          await Bun.sleep(10);
          return { approved: false };
        },
      } as unknown as ApprovalGate,
      workspacePath: root,
    });
    expect((await timedOut.post("opencode/fs/write", baseBody)).status).toBe(403);
    expect(timedOut.writes).toHaveLength(0);

    const cancelController = new AbortController();
    const cancelled = buildRouteApp({ gate: waitingGate(cancelController), workspacePath: root });
    const pendingCancel = cancelled.post("opencode/fs/write", baseBody, cancelController.signal);
    await Bun.sleep(0);
    cancelController.abort(new Error("cancelled"));
    expect((await pendingCancel).status).toBe(403);
    expect(cancelled.writes).toHaveLength(0);

    const mismatched = buildRouteApp({ gate, workspacePath: root });
    expect(
      (await mismatched.post("opencode/fs/write", { ...baseBody, workspace: other })).status,
    ).toBe(403);
    expect(mismatched.writes).toHaveLength(0);

    let active = 0;
    let maxActive = 0;
    const order: string[] = [];
    const concurrent = buildRouteApp({
      gate,
      workspacePath: root,
      writeFile: async (path: string) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${path}`);
        await Bun.sleep(15);
        order.push(`end:${path}`);
        active -= 1;
        return { path: join(root, path) };
      },
    });
    const [a, b] = await Promise.all([
      concurrent.post("opencode/fs/write", { ...baseBody, path: "a.txt" }),
      concurrent.post("opencode/fs/write", { ...baseBody, path: "b.txt" }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(maxActive).toBe(1);
    expect(order).toHaveLength(4);
    expect(order.slice(0, 2)).toEqual(
      order[0]!.startsWith("start:a.txt")
        ? ["start:a.txt", "end:a.txt"]
        : ["start:b.txt", "end:b.txt"],
    );
  });

  test("skill file route rejects symlink escapes from the skill directory", async () => {
    const root = tempRoot("matrix-skill-link-");
    const outside = tempRoot("matrix-skill-outside-");
    const skillDir = join(root, ".opencode/skills/tdd");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "# TDD");
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(join(outside, "secret.txt"), join(skillDir, "leak.txt"));

    const harness = buildRouteApp({
      gate: { requireApproval: async () => ({ approved: true }) } as unknown as ApprovalGate,
      workspacePath: root,
    });
    const res = await harness.app.request(
      `/api/mastra/matrix/opencode/skills/skill-1/file?workspace=${encodeURIComponent(root)}&path=leak.txt`,
    );
    expect(res.status).toBe(403);
    expect(harness.skillFiles).toHaveLength(0);
  });
});
