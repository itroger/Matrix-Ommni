import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { registerWorkspaceRoutes } from "../src/routes/workspace-routes.ts";
import {
  createSkill,
  MatrixChatWorkspaceEngine,
} from "../src/workspace/mastra-workspace.ts";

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

      const skills = await engine.listSkills();
      expect(skills.some((s) => s.name === "matrix-chat-workspace-assistant")).toBe(true);
      expect(skills.some((s) => s.name === "inline-extra-skill" && s.source === "inline")).toBe(
        true,
      );
      expect(skills.some((s) => s.name === "custom-demo-skill" && s.source === "workspace")).toBe(
        true,
      );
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
    });
    const app = new Hono();
    registerWorkspaceRoutes(app, "/api/mastra/matrix", {
      config: loadCoreConfig({ OMNI_WORKSPACE_ROOTS: tempRoot }),
      mcpHub: { listTools: () => [], listServers: () => [] } as never,
      chatWorkspaceEngine: engine,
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
        skills: Array<{ name: string }>;
      };
      expect(skillsBody.mode).toBe("chat-only");
      expect(skillsBody.skills.length).toBeGreaterThanOrEqual(2);
    } finally {
      await engine.destroy();
    }
  });

  test("resolves /skill <name> directives for inline skills", async () => {
    const engine = new MatrixChatWorkspaceEngine({
      basePath: tempRoot,
      allowedRoots: [tempRoot],
      enableSandbox: false,
      inlineSkills: [
        createSkill({
          name: "daily-brief",
          description: "Summarize daily updates",
          instructions: "Return 3 concise bullet points.",
        }),
      ],
    });

    try {
      const resolved = await engine.resolveSkillDirectivePrompt(
        "/skill daily-brief summarize today",
      );
      expect(resolved).toContain("Explicitly Activated Chat Skill (`daily-brief`)");
      expect(resolved).toContain("Return 3 concise bullet points.");

      const unmatched = await engine.resolveSkillDirectivePrompt("hello world");
      expect(unmatched).toBeNull();
    } finally {
      await engine.destroy();
    }
  });
});
