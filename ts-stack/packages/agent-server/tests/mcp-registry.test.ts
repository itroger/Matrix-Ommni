import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCPRegistry } from "@matrix-agent/core-infra";

async function run(command: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")} failed: ${stderr.trim()}`);
  }
}

describe("MCPRegistry built-in tools", () => {
  test("registers git.status and gates AppleScript tools behind the flag", () => {
    const disabled = new MCPRegistry({ enableAppleScripts: false });
    const disabledNames = disabled.listTools().map((tool) => tool.name);
    expect(disabledNames).toContain("git.status");
    expect(disabledNames.some((name) => name.startsWith("apple."))).toBe(false);

    const enabled = new MCPRegistry({ enableAppleScripts: true });
    const enabledNames = enabled.listTools().map((tool) => tool.name);
    expect(enabledNames).toContain("apple.notes.list");
    expect(enabledNames).toContain("apple.browser.open_url");
  });

  test("apple.app.open requires approval (medium) and browsers are allowlisted", () => {
    const registry = new MCPRegistry({ enableAppleScripts: true });
    const openApp = registry.listTools().find((tool) => tool.name === "apple.app.open");
    expect(openApp?.riskLevel).toBe("medium");

    // Browser tools document the allowlist in their schema description.
    const search = registry.listTools().find((tool) => tool.name === "apple.browser.search");
    const openUrl = registry.listTools().find((tool) => tool.name === "apple.browser.open_url");
    expect(String(search?.inputSchema.properties?.browser?.description)).toContain("白名单");
    expect(String(openUrl?.inputSchema.properties?.browser?.description)).toContain("白名单");
  });

  test("git.status inspects a real workspace without external helpers", async () => {
    const repo = mkdtempSync(join(tmpdir(), "matrix-mcp-git-"));
    try {
      await run(["git", "init", "-q"], repo);
      await run(["git", "config", "user.email", "test@example.com"], repo);
      await run(["git", "config", "user.name", "Matrix Test"], repo);
      writeFileSync(join(repo, "README.md"), "# Test\n");
      await run(["git", "add", "README.md"], repo);
      await run(["git", "commit", "-qm", "init"], repo);
      writeFileSync(join(repo, "untracked.txt"), "new\n");

      const registry = new MCPRegistry({
        enableAppleScripts: false,
        allowedWorkspaceRoots: [repo],
      });
      const result = (await registry.invokeTool("git.status", {
        workspacePath: repo,
      })) as { status: string };

      expect(result.status).toContain("untracked.txt");
      expect(result.status).toContain("## ");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("git.status fails closed without configured roots and rejects paths outside them", async () => {
    const repo = mkdtempSync(join(tmpdir(), "matrix-mcp-git-"));
    try {
      // No allowedWorkspaceRoots -> fail closed instead of inspecting anywhere.
      const unscoped = new MCPRegistry({ enableAppleScripts: false });
      await expect(
        unscoped.invokeTool("git.status", { workspacePath: repo }),
      ).rejects.toThrow(/no allowed workspace roots/);

      const registry = new MCPRegistry({
        enableAppleScripts: false,
        allowedWorkspaceRoots: [repo],
      });
      // Escape attempts via .. and absolute paths outside the roots are rejected.
      await expect(
        registry.invokeTool("git.status", { workspacePath: join(repo, "..") }),
      ).rejects.toThrow(/outside allowed roots/);
      await expect(
        registry.invokeTool("git.status", { cwd: "/etc" }),
      ).rejects.toThrow(/outside allowed roots/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("image.edit validates workspace containment and rejects sensitive files", async () => {
    const repo = mkdtempSync(join(tmpdir(), "matrix-mcp-img-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-mcp-img-outside-"));
    const editedPaths: string[][] = [];
    const fakeImageGen = {
      generate: async () => ({ path: "/tmp/gen.png" }),
      edit: async (input: { imagePaths: string[] }) => {
        editedPaths.push(input.imagePaths);
        return { path: "/tmp/edited.png" };
      },
      checkHealth: async () => ({ ok: true }),
    } as never;

    try {
      const validImg = join(repo, "photo.png");
      const envFile = join(repo, ".env");
      const outsideImg = join(outside, "secret.png");
      writeFileSync(validImg, "png");
      writeFileSync(envFile, "SECRET=1");
      writeFileSync(outsideImg, "png");

      const unscoped = new MCPRegistry({ enableAppleScripts: false, imageGen: fakeImageGen });
      await expect(
        unscoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [validImg] }),
      ).rejects.toThrow(/no allowed workspace roots/);

      const scoped = new MCPRegistry({
        enableAppleScripts: false,
        imageGen: fakeImageGen,
        allowedWorkspaceRoots: [repo],
      });
      await expect(
        scoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [outsideImg] }),
      ).rejects.toThrow(/outside allowed roots/);
      await expect(
        scoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [envFile] }),
      ).rejects.toThrow(/sensitive file/);

      await scoped.invokeTool("image.edit", { prompt: "brighten", imagePaths: [validImg] });
      expect(editedPaths).toEqual([[validImg]]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
