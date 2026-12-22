import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mastra } from "@mastra/core";
import { InMemoryStore } from "@mastra/core/storage";
import { Memory } from "@mastra/memory";
import {
  loadCoreConfig,
  localModelProvider,
  MatrixPostgresStore,
  ModelRouter,
  resolveModelProfile,
} from "@matrix-agent/core-infra";
import type { ModelTier, SendMessageRequest, Session } from "@matrix-agent/shared-types";
import { ApprovalGate } from "../src/approval/gate.ts";
import { SSEEventBus } from "../src/bus/sse-bus.ts";
import { MastraChatEngine } from "../src/engines/mastra-engine.ts";
import { QuestionGate } from "../src/forms/question-gate.ts";
import {
  createSkill,
  MatrixChatWorkspaceEngine,
} from "../src/mastra/workspace/mastra-workspace.ts";
import { listOpencodeSkills } from "../src/opencode/client/capabilities.ts";
import {
  createOpenCodeConnection,
  resolveOpenCodeClient,
} from "../src/opencode/client/connection.ts";
import type { OpenCodeClient } from "../src/opencode/client/sdk.ts";
import type { CodingExecutor } from "../src/opencode/execution/coding-executor.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";
import {
  type OpenCodeTurnDispatch,
  runEphemeralOpenCodeDispatch,
} from "../src/opencode/execution/turn-runner.ts";
import { removeRemoteSession } from "../src/opencode/session/lifecycle.ts";
import { MemoryBridge } from "../src/opencode/session/memory-bridge.ts";

interface MockCallRecord {
  modelId: string;
  promptText: string;
  toolNames: string[];
}

function createMockLanguageModel(
  modelId: string,
  responder: (promptText: string, callIndex: number) => string,
  records: MockCallRecord[],
) {
  let callIndex = 0;

  const extractPromptText = (params: any) => JSON.stringify(params?.prompt ?? "");
  const extractToolNames = (params: any): string[] =>
    Array.isArray(params?.tools) ? params.tools.map((t: any) => String(t?.name ?? "")) : [];

  return {
    specificationVersion: "v2" as const,
    provider: "test-provider",
    modelId,
    supportedUrls: {},
    async doGenerate(params: any) {
      const promptText = extractPromptText(params);
      records.push({ modelId, promptText, toolNames: extractToolNames(params) });
      const text = responder(promptText, callIndex++);
      return {
        content: [{ type: "text" as const, text }],
        finishReason: "stop" as const,
        usage: { inputTokens: 14, outputTokens: 22, totalTokens: 36 },
        warnings: [],
      };
    },
    async doStream(params: any) {
      const promptText = extractPromptText(params);
      records.push({ modelId, promptText, toolNames: extractToolNames(params) });
      const text = responder(promptText, callIndex++);
      const midpoint = Math.max(1, Math.floor(text.length / 2));
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (text === "CALL_DELEGATE" || text === "CALL_EDIT") {
            const edit = text === "CALL_EDIT";
            controller.enqueue({
              type: "tool-call",
              toolCallId: "call-1",
              toolName: edit ? "project_edit" : "delegate_opencode",
              input: edit
                ? JSON.stringify({ path: "demo.ts", replacement: "export const value = 1;" })
                : JSON.stringify({ task: "proposed work" }),
            });
            controller.enqueue({
              type: "finish",
              finishReason: "tool-calls",
              usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
            });
            controller.close();
            return;
          }
          controller.enqueue({ type: "text-start", id: "t-1" });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: text.slice(0, midpoint) });
          controller.enqueue({ type: "text-delta", id: "t-1", delta: text.slice(midpoint) });
          controller.enqueue({ type: "text-end", id: "t-1" });
          controller.enqueue({
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 16, outputTokens: 28, totalTokens: 44 },
          });
          controller.close();
        },
      });
      return { stream };
    },
  };
}

function createTestHarness(options?: {
  live?: boolean;
  approved?: boolean;
  delegation?: "manual" | "auto" | "off";
  workspace?: MatrixChatWorkspaceEngine;
  localSupportsTools?: boolean;
  localResponse?: (promptText: string, callIndex: number) => string;
  cloudResponse?: (promptText: string, callIndex: number) => string;
  vlmResponse?: (promptText: string, callIndex: number) => string;
}) {
  const config = loadCoreConfig({
    OMNI_WORKSPACE_ROOTS: [process.cwd(), tmpdir()].join(","),
    OPENCODE_DELEGATION: options?.delegation ?? "auto",
    MLX_VLM_MODEL: "flux3-pup-vlm",
    MLX_VLM_AUTO_IMAGE: "true",
    MLX_TIMEOUT_MS: options?.live ? "120000" : "15000",
  });

  const records: MockCallRecord[] = [];
  const localModel = createMockLanguageModel(
    "local-qwen",
    options?.localResponse ?? (() => "local reply"),
    records,
  );
  const cloudModel = createMockLanguageModel(
    "deepseek-chat",
    options?.cloudResponse ?? (() => "cloud reply"),
    records,
  );
  const vlmModel = createMockLanguageModel(
    "flux3-pup-vlm",
    options?.vlmResponse ?? (() => "A serene mountain lake at sunrise"),
    records,
  );

  let activeGuards = 0;
  let guardCalls = 0;
  const appendedMessages: Array<Record<string, unknown>> = [];
  const mcpInvocations: Array<{ toolName: string; args: Record<string, unknown> }> = [];

  const memory = new Memory({
    storage: new InMemoryStore(),
    options: {
      lastMessages: 20,
      workingMemory: {
        enabled: true,
        scope: "resource",
        template: "# User Profile\n- **Name**:",
      },
    },
  });

  const modelRouter = {
    resolve(tier: ModelTier, _mode: string, localModelId?: string) {
      if (localModelId === config.MLX_VLM_MODEL) {
        return {
          tier,
          provider: "mlx-vlm",
          modelId: config.MLX_VLM_MODEL,
          isLocal: true,
          model: vlmModel,
        };
      }
      if (tier === "cloud-fast") {
        return {
          tier,
          provider: "deepseek",
          modelId: "deepseek-chat",
          isLocal: false,
          model: cloudModel,
        };
      }
      return {
        tier,
        provider: "mlx",
        modelId: localModelId ?? "local-qwen",
        isLocal: true,
        model: localModel,
        ...(options?.localSupportsTools === false
          ? {
              profile: resolveModelProfile({
                modelId: localModelId ?? "local-qwen",
                provider: "mlx",
                overrides: { supportsTools: false },
                fallbackContextWindow: config.MLX_CONTEXT_WINDOW,
                fallbackMaxOutputTokens: config.MLX_MAX_TOKENS,
              }),
            }
          : {}),
      };
    },
    resolveVision() {
      return {
        tier: "local" as ModelTier,
        provider: "mlx-vlm",
        modelId: config.MLX_VLM_MODEL,
        isLocal: true,
        model: vlmModel,
      };
    },
    async checkLocalVLMHealth() {
      return { ok: true };
    },
    async executeWithGuard<T>(_resolved: unknown, _label: string, fn: () => Promise<T>) {
      guardCalls++;
      activeGuards++;
      try {
        return await fn();
      } finally {
        activeGuards--;
      }
    },
  };

  const memoryEngine = {
    resourceId: "matrix-test-user",
    memory,
    buildInputProcessors: () => [],
    getMemoryCallOptions: (session: Pick<Session, "id" | "title" | "mode" | "workspacePath">) => ({
      thread: { id: session.id, title: session.title },
      resource: "matrix-test-user",
    }),
    saveContextNote: async () => ({ id: "note-1" }),
    recallSemantic: async () => [],
  };

  const mcpHub = {
    getMastraMCPServers: () => ({}),
    listTools: () => [],
    getTool: () => undefined,
    getMastraTool: () => undefined,
    invokeTool: async (toolName: string, args: Record<string, unknown>) => {
      mcpInvocations.push({ toolName, args });
      return { ok: true, path: "/tmp/generated.png" };
    },
  };

  const sessions = new Map<string, Session>();
  const store = {
    appendMessage: async (msg: Record<string, unknown>) => {
      appendedMessages.push(msg);
      return { id: crypto.randomUUID(), ...msg };
    },
    getSession: async (id: string) => sessions.get(id) ?? null,
  };

  const bus = new SSEEventBus();
  const mastra = new Mastra({
    storage: new InMemoryStore({ id: "engine-singleton-store" }),
    mcpServers: mcpHub.getMastraMCPServers(),
  });

  const engine = new MastraChatEngine({
    chatWorkspaceEngine: options?.workspace,
    config,
    modelRouter: options?.live ? new ModelRouter(config) : (modelRouter as any),
    localModels: { ensureLoaded: async () => {} } as any,
    vlmModels: { ensureLoaded: async () => {} } as any,
    store: store as any,
    memoryEngine: memoryEngine as any,
    mcpHub: mcpHub as any,
    approvalGate: { requireApproval: async () => ({ approved: options?.approved ?? true }) } as any,
    questionGate: new QuestionGate(bus),
    bus,
    mastra,
  });

  return {
    engine,
    mastra,
    records,
    appendedMessages,
    mcpInvocations,
    sessions,
    store,
    getGuardStats: () => ({ activeGuards, guardCalls }),
  };
}

function makeSession(id = "session-1", modelTier: ModelTier = "local"): Session {
  const now = new Date().toISOString();
  return {
    id,
    title: "Test Session",
    mode: "chat",
    workspacePath: "/tmp/workspace",
    modelTier,
    createdAt: now,
    updatedAt: now,
  };
}

async function liveDispatch(
  client: OpenCodeClient,
  root: string,
  kind: OpenCodeTurnDispatch["kind"],
): Promise<OpenCodeTurnDispatch> {
  const text = "Do not use tools. Reply with only MATRIX_OK.";
  if (kind === "prompt") return { kind, text };

  const name = `matrix-check-${crypto.randomUUID().slice(0, 8)}`;
  const dir =
    kind === "command"
      ? join(root, ".opencode", "commands")
      : join(root, ".opencode", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, kind === "command" ? `${name}.md` : "SKILL.md"),
    `---\nname: ${name}\ndescription: Matrix test\n---\n${text}\n`,
  );
  if (kind === "command") return { kind, name, text: "" };
  const skill = (await listOpencodeSkills(client, root)).find((entry) => entry.name === name);
  if (!skill) throw new Error("OpenCode did not discover the project skill");
  return { kind, resume: true, id: skill.id };
}

describe("MastraChatEngine singleton Mastra + RequestContext", () => {
  test("offline auto uses local tools and explicit delegation never silently edits locally", async () => {
    const { engine, records } = createTestHarness();
    const session = { ...makeSession(), mode: "code" as const, workspacePath: process.cwd() };
    const offline: CodingExecutor = {
      id: "opencode",
      available: async () => false,
      execute: async () => {
        throw new Error("unexpected execution");
      },
      cancel: async () => {},
    };
    await engine.handleMessage(
      session,
      { platform: "cli", content: "review" },
      "auto",
      undefined,
      offline,
    );
    expect(records[0]!.toolNames).toContain("project_edit");
    expect(records[0]!.toolNames).not.toContain("delegate_opencode");
    expect(records[0]!.promptText).toContain("OpenCode is unavailable");
    expect(records[0]!.promptText).toContain("alternative coding engine");
    await expect(
      engine.handleMessage(
        session,
        { platform: "cli", content: "@opencode fix" },
        "explicit",
        undefined,
        offline,
      ),
    ).rejects.toThrow("OpenCode 服务不可用");
    expect(records).toHaveLength(1);
  });

  test("auto delegation requires approval before dispatching to OpenCode", async () => {
    const { engine, records, appendedMessages } = createTestHarness({
      approved: false,
      localResponse: (_, index) => (index === 0 ? "CALL_DELEGATE" : "declined"),
    });
    let called = false;
    await engine.handleMessage(
      { ...makeSession(), mode: "code", workspacePath: process.cwd() },
      { platform: "cli", content: "refactor across packages" },
      "auto",
      undefined,
      {
        id: "opencode",
        available: async () => true,
        execute: async () => {
          called = true;
          throw new Error("unexpected execution");
        },
        cancel: async () => {},
      },
    );
    expect(records[0]!.toolNames).toContain("delegate_opencode");
    expect(records[1]!.promptText).toContain("declined");
    expect(called).toBe(false);
    expect(appendedMessages[0]!.metadata).not.toHaveProperty("delegatedTo");
  });

  test.skipIf(process.env.MATRIX_LIVE_DELEGATION !== "1")(
    "live Mastra delegates a TypeScript edit to OpenCode and returns one answer",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "matrix-delegate-"));
      const config = loadCoreConfig({
        OPENCODE_AUTOSTART: "true",
        OPENCODE_PORT: process.env.OPENCODE_PORT,
        OMNI_WORKSPACE_ROOTS: root,
      });
      const bus = new SSEEventBus();
      const store = new MatrixPostgresStore(config.DATABASE_URL);
      const gate = new ApprovalGate(store, bus);
      const file = join(root, "answer.ts");
      const approve = spyOn(gate, "requireApproval").mockImplementation(async (request) => {
        const resources = request.payload.resources;
        return {
          approved:
            /^(edit|write|apply_patch)$/.test(request.toolName) &&
            Array.isArray(resources) &&
            resources.length === 1 &&
            [file, "answer.ts"].includes(resources[0]),
        };
      });
      try {
        writeFileSync(file, "export const answer = 41;\n");
        const executor = new OpenCodeV2Engine({
          config,
          bus,
          store,
          approvalGate: gate,
          modelRouter: new ModelRouter(config),
          memoryBridge: new MemoryBridge(store, bus),
        });
        const execute = spyOn(executor, "execute");
        const { engine, appendedMessages } = createTestHarness({
          live: true,
          delegation: "manual",
        });
        await engine.handleMessage(
          { ...makeSession(), workspacePath: root, mode: "code" },
          {
            platform: "cli",
            content:
              "@opencode Read answer.ts then use the edit tool to change 41 to 42. Only edit answer.ts. Do not run shell commands. Reply MATRIX_OK.",
          },
          "live-delegation",
          AbortSignal.timeout(900000),
          executor,
        );
        expect(execute).toHaveBeenCalledTimes(1);
        expect(await execute.mock.results[0]?.value).toMatchObject({
          ok: true,
          interrupted: false,
        });
        expect(readFileSync(file, "utf8").trim()).toBe("export const answer = 42;");
        expect(appendedMessages).toHaveLength(1);
        expect(appendedMessages[0]?.metadata).toMatchObject({
          engine: "mastra",
          delegatedTo: "opencode",
        });
        expect(appendedMessages[0]?.content).toBeTruthy();
      } finally {
        approve.mockRestore();
        await store.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    910000,
  );

  for (const kind of ["prompt", "command", "skill"] as const) {
    test.skipIf(process.env.MATRIX_LIVE_OPENCODE !== "1")(
      `live OpenCode isolated ${kind}`,
      async () => {
        const config = loadCoreConfig({
          OPENCODE_AUTOSTART: "true",
          OPENCODE_PORT: process.env.OPENCODE_PORT,
        });
        const connection = createOpenCodeConnection(config);
        const client = await resolveOpenCodeClient(connection, config);
        if (
          !connection.discoveredUrl ||
          !["localhost", "127.0.0.1", "[::1]"].includes(new URL(connection.discoveredUrl).hostname)
        )
          throw new Error("Expected a local OpenCode service");
        const root = mkdtempSync(join(tmpdir(), "matrix-native-"));
        let remoteId = "";
        try {
          const dispatch = await liveDispatch(client, root, kind);
          const result = await runEphemeralOpenCodeDispatch(
            {
              config,
              bus: new SSEEventBus(),
              resolveClient: async () => client,
              approvalGate: { requireApproval: async () => ({ approved: false }) } as never,
            },
            { ...makeSession(), mode: "code", workspacePath: root },
            root,
            dispatch,
            `live-${kind}`,
            {
              providerID:
                localModelProvider(config, config.MLX_DEFAULT_MODEL) === "mlx-vlm"
                  ? "mlx-vlm-local"
                  : "mlx-local",
              id: config.MLX_DEFAULT_MODEL,
            },
            AbortSignal.timeout(150000),
            (id) => {
              remoteId = id;
            },
          );
          expect(remoteId).toBeTruthy();
          expect(result.error).toBeUndefined();
          expect(result.text).toContain("MATRIX_OK");
        } finally {
          try {
            if (remoteId) await removeRemoteSession(client, remoteId);
          } finally {
            rmSync(root, { recursive: true, force: true });
          }
        }
      },
      160000,
    );
  }

  test("native skills inject catalog metadata only, explicit /skill loads target body once, and mode gates stay intact", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-skills-"));
    const workspace = new MatrixChatWorkspaceEngine({
      basePath: root,
      allowedRoots: [root],
      enableSandbox: false,
      inlineSkills: [
        createSkill({
          name: "alpha-skill",
          description: "Alpha discovery description",
          instructions: "SKILL_BODY_ALPHA_MARKER should only appear when explicitly selected.",
        }),
        createSkill({
          name: "beta-skill",
          description: "Beta discovery description",
          instructions: "SKILL_BODY_BETA_MARKER follow the beta checklist.",
        }),
      ],
    });
    try {
      const { engine, records } = createTestHarness({ delegation: "off", workspace });
      const session = makeSession("session-skills", "local");

      await engine.handleMessage(session, { platform: "cli", content: "hello" }, "skills-normal");
      const normalPrompt = records[0]!.promptText;
      expect(normalPrompt).toContain("alpha-skill");
      expect(normalPrompt).toContain("Beta discovery description");
      expect(normalPrompt).not.toContain("SKILL_BODY_ALPHA_MARKER");
      expect(normalPrompt).not.toContain("SKILL_BODY_BETA_MARKER");
      expect(records[0]!.toolNames).toContain("skill");

      // Explicit directive is case-insensitive and activates only the target body once.
      await engine.handleMessage(
        session,
        { platform: "cli", content: "/skill BETA-skill summarize" },
        "skills-explicit",
      );
      const explicitPrompt = records[1]!.promptText;
      expect(explicitPrompt).toContain("Explicitly Activated Chat Skill (`beta-skill`)");
      expect(explicitPrompt.split("SKILL_BODY_BETA_MARKER").length - 1).toBe(1);
      expect(explicitPrompt).not.toContain("SKILL_BODY_ALPHA_MARKER");

      // Next ordinary turn does not force the previous skill body again.
      await engine.handleMessage(session, { platform: "cli", content: "follow up" }, "skills-next");
      const nextPrompt = records[2]!.promptText;
      expect(nextPrompt).not.toContain("SKILL_BODY_BETA_MARKER");
      expect(nextPrompt).not.toContain("Explicitly Activated Chat Skill");

      // Unknown skill directive is a no-op and does not throw.
      await engine.handleMessage(
        session,
        { platform: "cli", content: "/skill missing-skill hi" },
        "skills-unknown",
      );
      expect(records[3]!.promptText).not.toContain("Explicitly Activated Chat Skill");

      // Image mode exposes no skill tools and no skill bodies/catalog.
      await engine.handleMessage(
        session,
        { platform: "cli", content: "draw a lake", turnMode: "image" },
        "skills-image",
      );
      expect(records[4]!.toolNames).toHaveLength(0);
      expect(records[4]!.promptText).not.toContain("SKILL_BODY_ALPHA_MARKER");
      expect(records[4]!.promptText).not.toContain("SKILL_BODY_BETA_MARKER");
      expect(records[4]!.promptText).not.toContain("alpha-skill");

      // Code mode uses its own workspace and does not expose Chat inline skills.
      await engine.handleMessage(
        { ...session, mode: "code", workspacePath: root },
        { platform: "cli", content: "inspect the repo" },
        "skills-code",
      );
      const codeRecord = records[5]!;
      expect(codeRecord.promptText).not.toContain("SKILL_BODY_BETA_MARKER");
      expect(codeRecord.promptText).not.toContain("Alpha discovery description");
      expect(codeRecord.toolNames).not.toContain("skill");
    } finally {
      await workspace.destroy();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("explicit /skill resolves native inline and workspace skills for tool-less local models without enabling tools", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-skills-no-tools-"));
    const workspaceSkillDir = join(root, "skills", "workspace-only-skill");
    mkdirSync(workspaceSkillDir, { recursive: true });
    writeFileSync(
      join(workspaceSkillDir, "SKILL.md"),
      [
        "---",
        "name: workspace-only-skill",
        "description: Workspace skill for explicit lookup",
        "---",
        "WORKSPACE_SKILL_BODY_MARKER run the workspace checklist.",
      ].join("\n"),
      "utf8",
    );
    const workspace = new MatrixChatWorkspaceEngine({
      basePath: root,
      allowedRoots: [root],
      enableSandbox: false,
      inlineSkills: [
        createSkill({
          name: "inline-only-skill",
          description: "Inline skill for explicit lookup",
          instructions: "INLINE_SKILL_BODY_MARKER follow the inline checklist.",
        }),
      ],
    });
    try {
      const { engine, records } = createTestHarness({
        delegation: "off",
        workspace,
        localSupportsTools: false,
      });
      const session = makeSession("session-skills-no-tools", "local");

      // Tool-less turns keep autonomous skills catalog/tools disabled.
      await engine.handleMessage(session, { platform: "cli", content: "hello" }, "no-tools-normal");
      expect(records[0]!.toolNames).not.toContain("skill");
      expect(records[0]!.promptText).not.toContain("inline-only-skill");
      expect(records[0]!.promptText).not.toContain("INLINE_SKILL_BODY_MARKER");

      // Explicit /skill still resolves inline and workspace skills natively.
      await engine.handleMessage(
        session,
        { platform: "cli", content: "/skill INLINE-only-skill summarize" },
        "no-tools-inline",
      );
      expect(records[1]!.toolNames).not.toContain("skill");
      expect(records[1]!.promptText).toContain(
        "Explicitly Activated Chat Skill (`inline-only-skill`)",
      );
      expect(records[1]!.promptText.split("INLINE_SKILL_BODY_MARKER").length - 1).toBe(1);
      expect(records[1]!.promptText).not.toContain("WORKSPACE_SKILL_BODY_MARKER");

      await engine.handleMessage(
        session,
        { platform: "cli", content: "/skill workspace-only-skill summarize" },
        "no-tools-workspace",
      );
      expect(records[2]!.toolNames).not.toContain("skill");
      expect(records[2]!.promptText).toContain(
        "Explicitly Activated Chat Skill (`workspace-only-skill`)",
      );
      expect(records[2]!.promptText.split("WORKSPACE_SKILL_BODY_MARKER").length - 1).toBe(1);
      expect(records[2]!.promptText).not.toContain("INLINE_SKILL_BODY_MARKER");
    } finally {
      await workspace.destroy();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test.skipIf(process.env.MATRIX_LIVE_MLX !== "1")(
    "live MLX resolves a definition through Mastra and LSP",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "matrix-live-"));
      try {
        const target = `source-${crypto.randomUUID()}.ts`;
        writeFileSync(join(root, target), "\n\nexport const answer = 42;");
        writeFileSync(
          join(root, "main.ts"),
          `import { answer } from "./${target.slice(0, -3)}";\nanswer;`,
        );
        const { engine, appendedMessages } = createTestHarness({
          live: true,
          approved: false,
          delegation: "off",
        });
        const start = performance.now();
        await engine.handleMessage(
          { ...makeSession(), workspacePath: root, mode: "code" },
          {
            platform: "cli",
            content:
              "Call project_lsp once with " +
              JSON.stringify({
                path: "main.ts",
                related: [target],
                query: "definition",
                line: 2,
                column: 1,
              }) +
              ". Return only the resulting path:line:column. Do not use other tools.",
          },
          "live-lsp",
          AbortSignal.timeout(150000),
        );
        console.log("MLX + Mastra + LSP ms", Math.round(performance.now() - start));
        expect(appendedMessages[0]?.content).toContain(`${target}:3:14`);
        expect(JSON.stringify(appendedMessages[0]?.metadata)).toContain("project_lsp");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    160000,
  );

  test("Code resolves Matrix commands, skills and references in a normal Mastra turn", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-catalog-"));
    try {
      const { engine, records } = createTestHarness({ delegation: "off" });
      mkdirSync(join(root, ".matrix/commands"), { recursive: true });
      mkdirSync(join(root, ".matrix/skills/audit"), { recursive: true });
      writeFileSync(join(root, ".matrix/commands/check.md"), "Verify changes to $ARGUMENTS");
      writeFileSync(join(root, ".matrix/skills/audit/SKILL.md"), "Check for missing tests");
      writeFileSync(join(root, ".matrix/references.json"), '[{"name":"entry","path":"main.ts"}]');
      writeFileSync(join(root, "main.ts"), "export {}");
      await engine.handleMessage(
        { ...makeSession(), workspacePath: root, mode: "code" },
        { platform: "web", content: "/check @entry /skill audit" },
        "catalog",
      );
      expect(records[0]!.promptText).toContain("Verify changes to @entry");
      expect(records[0]!.promptText).toContain("Check for missing tests");
      expect(records[0]!.promptText).toContain("@entry = main.ts");
      expect(records[0]!.toolNames).not.toContain("delegate_opencode");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("Code edits a real file with delegation off and no OpenCode client", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-agent-"));
    try {
      const { engine, records, appendedMessages } = createTestHarness({
        delegation: "off",
        localResponse: (_, index) => (index === 0 ? "CALL_EDIT" : "done"),
      });
      const session = makeSession();
      await engine.handleMessage(
        { ...session, workspacePath: root, mode: "code" },
        { platform: "cli", content: "create demo.ts" },
        "edit",
      );
      expect(records[0]!.toolNames).not.toContain("delegate_opencode");
      expect(records[0]!.toolNames).toContain("project_structure");
      expect(records[0]!.toolNames).toContain("project_lsp");
      expect(appendedMessages[0]).toMatchObject({
        metadata: {
          turnId: "edit",
          turnMode: "code",
          engine: "mastra",
          diffs: [{ filePath: "demo.ts", additions: 1, deletions: 0, status: "added" }],
        },
      });
      await engine.handleMessage(
        session,
        { platform: "cli", content: "summarize the change" },
        "chat",
      );
      expect(records.at(-1)!.promptText).toContain("create demo.ts");
      expect(records.at(-1)!.toolNames).not.toContain("project_edit");
      expect(records.at(-1)!.toolNames).not.toContain("project_lsp");
      expect(readFileSync(join(root, "demo.ts"), "utf8")).toBe("export const value = 1;");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("only explicitly opted-in Code turns can delegate, with one Mastra answer", async () => {
    const workspace = new MatrixChatWorkspaceEngine({
      basePath: process.cwd(),
      allowedRoots: [process.cwd()],
      enableSandbox: false,
    });
    const { engine, records, appendedMessages } = createTestHarness({
      workspace,
      delegation: "manual",
      localResponse: (_, index) => (index === 1 ? "CALL_DELEGATE" : "final answer"),
    });
    const session = makeSession();
    const tasks: string[] = [];
    const executor: CodingExecutor = {
      id: "opencode",
      available: async () => true,
      execute: async (task) => {
        tasks.push(task.prompt);
        return {
          ok: true,
          text: "worker-output",
          truncated: false,
          interrupted: false,
          error: undefined,
        };
      },
      cancel: async () => {},
    };
    const input = { platform: "cli" as const, content: "@opencode run tests" };
    await engine.handleMessage(session, input, "chat", undefined, executor);
    session.mode = "code";
    session.workspacePath = process.cwd();
    await engine.handleMessage(session, input, "code", undefined, executor);
    await engine.handleMessage(
      session,
      { ...input, content: "review" },
      "review",
      undefined,
      executor,
    );
    expect(tasks).toEqual(["run tests"]);
    await workspace.destroy();
    expect(records[1]!.toolNames).toContain("mastra_workspace_read_file");
    expect(records[1]!.toolNames).toContain("delegate_opencode");
    expect(records[2]!.toolNames).not.toContain("delegate_opencode");
    expect(records[0]!.toolNames).not.toContain("delegate_opencode");
    expect(records[2]!.promptText).toContain("worker-output");
    expect(records.at(-1)!.toolNames).not.toContain("delegate_opencode");
    expect(records.at(-1)!.toolNames).toContain("project_edit");
    expect(records.at(-1)!.toolNames).not.toContain("mastra_workspace_write_file");
    expect(appendedMessages).toHaveLength(3);
    expect(appendedMessages[1]).toMatchObject({
      mode: "code",
      metadata: { engine: "mastra", delegatedTo: "opencode" },
    });
  });

  test("reuses the same Mastra and Agent singletons across turns while resolving per-turn RequestContext dynamically", async () => {
    const { engine, mastra, records, mcpInvocations } = createTestHarness();
    const agentBefore = mastra.getAgent("matrixChat");

    const session = makeSession("session-singleton-1", "local");

    // Turn 1: local model with activeApp context
    const turn1: SendMessageRequest = {
      content: "Hello local",
      platform: "cli",
      modelTier: "local",
      context: { activeApp: "Xcode", selectedText: "struct App {}" },
    };
    await engine.handleMessage(session, turn1, "msg-1");

    // Turn 2: cloud model without activeApp context
    const turn2: SendMessageRequest = {
      content: "Hello cloud",
      platform: "cli",
      modelTier: "cloud-fast",
    };
    await engine.handleMessage(session, turn2, "msg-2");

    // Turn 3: PUP auto-image mode (no tools, captioner instructions)
    const turn3: SendMessageRequest = {
      turnMode: "image",
      content: "draw a lake",
      platform: "cli",
      modelTier: "cloud-fast",
    };
    await engine.handleMessage(session, turn3, "msg-3");

    // Exact same Mastra & Agent instances reused across every turn
    expect(mastra.getAgent("matrixChat")).toBe(agentBefore);

    // Three turns routed to three distinct models via RequestContext
    expect(records).toHaveLength(3);
    expect(records[0]!.modelId).toBe("local-qwen");
    expect(records[0]!.promptText).toContain("Xcode");
    expect(records[0]!.toolNames).toContain("memory_save_fact");

    expect(records[1]!.modelId).toBe("deepseek-chat");
    expect(records[1]!.promptText).not.toContain("Xcode");
    expect(records[1]!.toolNames).toContain("memory_save_fact");

    expect(records[2]!.modelId).toBe("flux3-pup-vlm");
    expect(records[2]!.promptText).toContain("FLUX 3 Klein prompt upsampler");
    expect(records[2]!.toolNames).toHaveLength(0);
    expect(mcpInvocations).toEqual([
      {
        toolName: "image.generate",
        args: { prompt: "A serene mountain lake at sunrise", upsample: false },
      },
    ]);
  });
});

// Structured output on the singleton Mastra agent is served natively via
// `agent.generate(..., { structuredOutput })` / `agent.stream(..., { structuredOutput })`
// and `@mastra/hono` `POST /api/mastra/agents/matrixChat/generate|stream`.
