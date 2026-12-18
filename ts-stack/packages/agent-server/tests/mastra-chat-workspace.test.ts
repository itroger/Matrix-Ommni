import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Mastra } from "@mastra/core";
import { Agent } from "@mastra/core/agent";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { createTurnRequestContext } from "../src/mastra/context/turn-context.ts";
import {
  createSkill,
  MatrixChatWorkspaceEngine,
} from "../src/mastra/workspace/mastra-workspace.ts";
import { registerWorkspaceRoutes } from "../src/routes/workspace-routes.ts";

function createSkillsAgent(engine: MatrixChatWorkspaceEngine) {
  const agent = new Agent({
    id: "matrix-chat-assistant",
    name: "matrix-chat-assistant",
    instructions: "Test agent",
    model: {
      specificationVersion: "v2",
      provider: "test",
      modelId: "test",
      supportedUrls: {},
      doGenerate: async () => ({
        content: [{ type: "text", text: "ok" }],
        finishReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        warnings: [],
      }),
    } as never,
    skills: () => engine.getInlineSkills(),
    workspace: engine.getWorkspace(),
  });
  const mastra = new Mastra({});
  mastra.addAgent(agent, "matrixChat");
  return { agent, mastra };
}

function skillsRequestContext() {
  return createTurnRequestContext({
    sessionId: "test-skills",
    modelTier: "local",
    resolved: {
      provider: "mlx",
      modelId: "test",
      isLocal: true,
      model: {} as never,
    },
    instructions: "",
    pupAutoImage: false,
    enableTools: true,
  });
}

const tempRoot = mkdtempSync(join(tmpdir(), "matrix-chat-ws-test-"));

afterAll(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("Chat-mode Mastra Workspace / Sandbox / Skills (@mastra/core/workspace & @mastra/core/skills)", () => {
  test("initializes LocalFilesystem, LocalSandbox, and discovers inline + SKILL.md skills", async () => {
    const skillDir = join(tempRoot, "skills", "custom-demo-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: custom-demo-skill",
        "description: Discovered from workspace skills directory",
        "---",
        "Always return concise summaries.",
      ].join("\n"),
      "utf8",
    );
    // Same-name workspace skill must lose to the agent-level inline skill.
    const conflictDir = join(tempRoot, "skills", "inline-extra-skill");
    mkdirSync(conflictDir, { recursive: true });
    writeFileSync(
      join(conflictDir, "SKILL.md"),
      [
        "---",
        "name: inline-extra-skill",
        "description: Workspace conflict should be hidden",
        "---",
        "Workspace conflict body.",
      ].join("\n"),
      "utf8",
    );

    const engine = new MatrixChatWorkspaceEngine({
      basePath: tempRoot,
      allowedRoots: [tempRoot],
      enableSandbox: true,
      inlineSkills: [
        createSkill({
          name: "inline-extra-skill",
          description: "Registered inline via @mastra/core/skills",
          instructions: "Provide structured bullet points.",
        }),
      ],
    });

    try {
      await engine.ensureInitialized();
      const status = engine.getStatus();
      expect(status.mode).toBe("chat-only");
      expect(status.engine).toBe("@mastra/core/workspace");
      expect(status.skillsEngine).toBe("@mastra/core/skills");
      expect(status.status).toBe("ready");
      expect(status.hasFilesystem).toBe(true);
      expect(status.hasSandbox).toBe(true);

      const ws = engine.getWorkspace();
      await ws.filesystem?.writeFile("hello.txt", "matrix-chat-workspace");
      const content = await ws.filesystem?.readFile("hello.txt", { encoding: "utf8" });
      expect(content).toBe("matrix-chat-workspace");

      const { agent } = createSkillsAgent(engine);
      const skills = await agent.listSkills({ requestContext: skillsRequestContext() });
      expect(skills.some((s) => s.name === "matrix-chat-workspace-assistant")).toBe(true);
      const inlineExtra = skills.filter((s) => s.name === "inline-extra-skill");
      expect(inlineExtra).toHaveLength(1);
      expect(inlineExtra[0]!.description).toBe("Registered inline via @mastra/core/skills");
      expect(inlineExtra[0]!.path).toBe("inline/inline-extra-skill");
      const workspaceSkill = skills.find((s) => s.name === "custom-demo-skill");
      expect(workspaceSkill).toBeDefined();
      expect(workspaceSkill!.path.startsWith("inline/")).toBe(false);

      // Runtime registration becomes visible to subsequent Agent skill discovery.
      engine.registerInlineSkill(
        createSkill({
          name: "runtime-registered-skill",
          description: "Registered after startup",
          instructions: "Runtime body marker.",
        }),
      );
      const afterRegister = await agent.listSkills({ requestContext: skillsRequestContext() });
      expect(afterRegister.some((s) => s.name === "runtime-registered-skill")).toBe(true);

      const runtimeSkill = await agent.getSkill("runtime-registered-skill", {
        requestContext: skillsRequestContext(),
      });
      expect(runtimeSkill?.instructions).toContain("Runtime body marker.");
      expect(
        await agent.getSkill("unknown-skill", { requestContext: skillsRequestContext() }),
      ).toBeNull();
    } finally {
      await engine.destroy();
    }
  });

  test("enforces allowedRoots boundary (fail closed)", () => {
    expect(
      () =>
        new MatrixChatWorkspaceEngine({
          basePath: "/etc",
          allowedRoots: [tempRoot],
        }),
    ).toThrow("outside allowed OMNI_WORKSPACE_ROOTS");
  });

  test("exposes Chat-only workspace skills route and lifecycle status", async () => {
    const engine = new MatrixChatWorkspaceEngine({
      basePath: tempRoot,
      allowedRoots: [tempRoot],
      enableSandbox: true,
      inlineSkills: [
        createSkill({
          name: "daily-brief",
          description: "Summarize daily updates",
          instructions: "Return 3 concise bullet points.",
        }),
      ],
    });
    const { mastra } = createSkillsAgent(engine);
    const app = new Hono();
    registerWorkspaceRoutes(app, "/api/mastra/matrix", {
      config: loadCoreConfig({ OMNI_WORKSPACE_ROOTS: tempRoot }),
      mcpHub: { listTools: () => [], listServers: () => [] } as never,
      chatWorkspaceEngine: engine,
      mastra,
    });

    try {
      await engine.ensureInitialized();
      const status = engine.getStatus();
      expect(status.mode).toBe("chat-only");
      expect(status.status).toBe("ready");
      expect(status.hasSandbox).toBe(true);

      const skillsRes = await app.request("/api/mastra/matrix/chat/workspace/skills");
      expect(skillsRes.status).toBe(200);
      const skillsBody = (await skillsRes.json()) as {
        mode: string;
        skills: Array<{ name: string; source: string; path?: string }>;
      };
      expect(skillsBody.mode).toBe("chat-only");
      expect(skillsBody.skills.length).toBeGreaterThanOrEqual(2);
      const daily = skillsBody.skills.find((s) => s.name === "daily-brief");
      expect(daily).toMatchObject({ source: "inline" });
      expect(daily?.path).toBeUndefined();
      const workspaceSkill = skillsBody.skills.find((s) => s.name === "custom-demo-skill");
      expect(workspaceSkill).toMatchObject({ source: "workspace" });
      expect(workspaceSkill?.path).toBeTruthy();
    } finally {
      await engine.destroy();
    }
  });
});
