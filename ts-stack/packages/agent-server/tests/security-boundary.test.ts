import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import {
  assertPathInsideRoots,
  buildSafeReadOnlyInvocation,
  isPathInsideRoot,
  isSafeReadOnlyShellCommand,
  loadCoreConfig,
  resolveInsideRoot,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { MatrixMCPHub } from "../src/mcp/mastra-mcp.ts";
import { registerWorkspaceRoutes } from "../src/routes/workspace-routes.ts";
import { registerCoreRoutes } from "../src/routes/core-routes.ts";
import {
  buildAllowedHostnames,
  normalizeHostHeader,
  resolveLocalAuthToken,
} from "../src/security/local-access.ts";

describe("workspace and RAG path guards", () => {
  test("allows paths inside the workspace and rejects traversal", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-workspace-"));
    try {
      expect(resolveInsideRoot(root, "src/app.ts")).toBe(join(root, "src/app.ts"));
      expect(resolveInsideRoot(root, ".")).toBe(root);
      expect(() => resolveInsideRoot(root, "../secret.txt")).toThrow(/escapes the active workspace/);
      expect(() => resolveInsideRoot(root, "/etc/passwd")).toThrow(/escapes the active workspace/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects symlinks that escape the workspace", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-outside-"));
    try {
      writeFileSync(join(outside, "secret.txt"), "top secret");
      symlinkSync(outside, join(root, "escape"), "dir");
      expect(() => resolveInsideRoot(root, "escape/secret.txt")).toThrow(/via symlink/);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("limits RAG ingestion to configured roots", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-rag-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-rag-outside-"));
    try {
      const doc = join(root, "notes.md");
      const secret = join(outside, "secret.md");
      writeFileSync(doc, "# Notes");
      writeFileSync(secret, "# Secret");

      expect(assertPathInsideRoots([root], doc)).toBe(doc);
      expect(() => assertPathInsideRoots([root], secret)).toThrow(/outside allowed roots/);
      symlinkSync(secret, join(root, "leak.md"), "file");
      expect(() => assertPathInsideRoots([root], join(root, "leak.md"))).toThrow(
        /outside allowed roots/,
      );
      expect(isPathInsideRoot(root, doc)).toBe(true);
      expect(isPathInsideRoot(root, secret)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("shell command policy", () => {
  let root: string;
  let outside: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "matrix-shell-root-"));
    outside = mkdtempSync(join(tmpdir(), "matrix-shell-outside-"));
    writeFileSync(join(root, "README.md"), "# Readme");
    writeFileSync(join(root, ".env"), "SECRET=1");
    writeFileSync(join(root, "server.pem"), "pem");
    writeFileSync(join(root, "id_rsa"), "key");
    mkdirSync(join(root, "src"));
    writeFileSync(join(outside, "secret.txt"), "top secret");
    symlinkSync(join(outside, "secret.txt"), join(root, "leak"), "file");
    symlinkSync(join(root, ".env"), join(root, "env-link"), "file");
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const isSafe = (command: string) => isSafeReadOnlyShellCommand(command, { root });

  test("allows simple read-only commands with relative paths", () => {
    expect(isSafe("ls -la")).toBe(true);
    expect(isSafe("git status --short")).toBe(true);
    expect(isSafe("git diff --stat -- .")).toBe(true);
    expect(isSafe("git log --pretty=format:%h")).toBe(true);
    expect(isSafe("rg TODO src")).toBe(true);
    expect(isSafe("cat README.md")).toBe(true);
  });

  test("requires approval for writes, composition, escapes, and absolute paths", () => {
    expect(isSafe("bun run build")).toBe(false);
    expect(isSafe("rm -rf dist")).toBe(false);
    expect(isSafe("ls; rm -rf /")).toBe(false);
    expect(isSafe("cat /etc/passwd")).toBe(false);
    expect(isSafe("cat ../../secret")).toBe(false);
    expect(isSafe("git push --force")).toBe(false);
    expect(isSafe("git branch -D main")).toBe(false);
    expect(isSafe("git diff --output=patch.diff")).toBe(false);
    expect(isSafe("rg --pre 'cat' pattern")).toBe(false);
    expect(isSafe("echo $(whoami)")).toBe(false);
  });

  test("requires approval for sensitive files, even inside the workspace", () => {
    expect(isSafe("cat .env")).toBe(false);
    expect(isSafe("cat .env.local")).toBe(false);
    expect(isSafe("cat server.pem")).toBe(false);
    expect(isSafe("cat id_rsa")).toBe(false);
    expect(isSafe("rg SECRET .env")).toBe(false);
    expect(isSafe("git show HEAD:.env")).toBe(false);
  });

  test("requires approval for symlinks escaping the workspace", () => {
    expect(isSafe("cat leak")).toBe(false);
    expect(isSafe("rg secret leak")).toBe(false);
    expect(isSafe("ls leak")).toBe(false);
  });

  test("requires approval for in-workspace symlinks to sensitive files", () => {
    expect(isSafe("cat env-link")).toBe(false);
    expect(isSafe("rg SECRET env-link")).toBe(false);
  });

  test("rejects --flag=path bypass attempts for escapes, absolute paths, and sensitive files", () => {
    expect(isSafe("rg --ignore-file=.env pattern")).toBe(false);
    expect(isSafe("rg --ignore-file=leak pattern")).toBe(false);
    expect(isSafe("rg --ignore-file=env-link pattern")).toBe(false);
    expect(isSafe("rg --ignore-file=../secret.txt pattern")).toBe(false);
    expect(isSafe("rg --ignore-file=/etc/passwd pattern")).toBe(false);
    expect(isSafe("grep --file=.env pattern README.md")).toBe(false);
    expect(isSafe("git log --pretty=format:%h")).toBe(true);
  });

  test("fails closed for path arguments without a workspace root", () => {
    expect(isSafeReadOnlyShellCommand("cat README.md")).toBe(false);
    expect(isSafeReadOnlyShellCommand("rg TODO src")).toBe(false);
    expect(isSafeReadOnlyShellCommand("ls -la")).toBe(true);
    expect(isSafeReadOnlyShellCommand("git status --short")).toBe(true);
  });

  test("hardens git invocations against repo config escapes", () => {
    const diff = buildSafeReadOnlyInvocation("git diff HEAD", { root });
    expect(diff).not.toBeNull();
    expect(diff!.argv.slice(0, 2)).toEqual(["git", "--no-pager"]);
    expect(diff!.argv).toContain("diff.external=");
    const diffIndex = diff!.argv.indexOf("diff");
    expect(diff!.argv.slice(diffIndex + 1, diffIndex + 3)).toEqual([
      "--no-ext-diff",
      "--no-textconv",
    ]);
    expect(diff!.env.GIT_CONFIG_NOSYSTEM).toBe("1");

    const status = buildSafeReadOnlyInvocation("git status --short", { root });
    expect(status).not.toBeNull();
    expect(status!.argv).toContain("core.fsmonitor=false");
    expect(status!.argv).not.toContain("--no-ext-diff");
  });

  test("allows read-only branch listing flags", () => {
    expect(isSafe("git branch")).toBe(true);
    expect(isSafe("git branch -a")).toBe(true);
    expect(isSafe("git branch --show-current")).toBe(true);
  });
});

describe("local API host allowlist", () => {
  test("normalizes ports, IPv6 brackets and bare hostnames", () => {
    expect(normalizeHostHeader("127.0.0.1:3000")).toBe("127.0.0.1");
    expect(normalizeHostHeader("localhost:3001")).toBe("localhost");
    expect(normalizeHostHeader("[::1]:3000")).toBe("::1");
    expect(normalizeHostHeader("evil.example")).toBe("evil.example");
    expect(normalizeHostHeader(undefined)).toBeNull();
  });

  test("only allows loopback and the configured bind host", () => {
    const allowed = buildAllowedHostnames("127.0.0.1");
    expect(allowed.has("127.0.0.1")).toBe(true);
    expect(allowed.has("localhost")).toBe(true);
    expect(allowed.has("::1")).toBe(true);
    expect(allowed.has("evil.example")).toBe(false);

    // Wildcard binds must not turn into a wildcard Host allowlist.
    const wildcard = buildAllowedHostnames("0.0.0.0");
    expect(wildcard.has("evil.example")).toBe(false);
    expect(wildcard.has("127.0.0.1")).toBe(true);
  });

  test("OMNI_ALLOWED_HOSTS unlocks Tailscale IP access for 0.0.0.0 binds", () => {
    const allowed = buildAllowedHostnames("0.0.0.0", ["100.64.12.7"]);
    expect(allowed.has("100.64.12.7")).toBe(true);
    expect(allowed.has("evil.example")).toBe(false);
  });

  test("prefers an explicit auth token over the Keychain one", () => {
    expect(resolveLocalAuthToken("explicit-token")).toEqual({
      token: "explicit-token",
      persisted: true,
      source: "env",
    });
  });
});

describe("workspace browser allowlist", () => {
  test("rejects directories outside the configured roots", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-ws-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-ws-outside-"));
    const secret = join(outside, "secret");
    mkdirSync(secret);

    try {
      const app = new Hono();
      const config = loadCoreConfig({
        OPENCODE_DEFAULT_WORKSPACE: root,
        OMNI_WORKSPACE_ROOTS: root,
      });
      const mcpHub = { listTools: () => [], listServers: () => [] } as unknown as MatrixMCPHub;
      registerWorkspaceRoutes(app, "/api/mastra/matrix", { config, mcpHub });

      const inside = await app.request(
        `/api/mastra/matrix/workspaces?dir=${encodeURIComponent(root)}`,
      );
      expect(inside.status).toBe(200);
      const insideBody = (await inside.json()) as {
        currentDir: string;
        parentDir: string | null;
      };
      expect(insideBody.currentDir).toBe(root);
      expect(insideBody.parentDir).toBeNull();

      const denied = await app.request(
        `/api/mastra/matrix/workspaces?dir=${encodeURIComponent(outside)}`,
      );
      expect(denied.status).toBe(403);

      // A symlink inside the allowed root must not expose an outside directory.
      const link = join(root, "escape");
      symlinkSync(outside, link, "dir");
      const viaLink = await app.request(
        `/api/mastra/matrix/workspaces?dir=${encodeURIComponent(link)}`,
      );
      expect(viaLink.status).toBe(403);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("secure server defaults", () => {
  test("binds loopback and restricts browser origins", () => {
    const config = loadCoreConfig({});
    expect(config.OMNI_HOST).toBe("127.0.0.1");
    expect(config.OMNI_ALLOWED_ORIGINS).toContain("http://localhost:3001");
    expect(config.OMNI_ALLOWED_ORIGINS).toContain("http://127.0.0.1:3001");
    expect(config.OMNI_WORKSPACE_ROOTS).toEqual([]);
  });
});

describe("session workspace allowlist", () => {
  test("resolveWorkspacePathInsideRoots rejects paths outside the roots", () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-sess-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-sess-outside-"));
    try {
      expect(resolveWorkspacePathInsideRoots([root], join(root, "project"))).toBe(
        join(root, "project"),
      );
      expect(resolveWorkspacePathInsideRoots([root], outside)).toBeNull();
      // Even existing directories outside the roots are denied (e.g. /etc).
      expect(resolveWorkspacePathInsideRoots([root], "/etc")).toBeNull();
      // A symlink inside the root cannot smuggle in an outside directory.
      symlinkSync(outside, join(root, "escape"), "dir");
      expect(resolveWorkspacePathInsideRoots([root], join(root, "escape"))).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("create and patch session reject workspaces outside the roots", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-sess-api-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-sess-api-outside-"));
    const project = join(root, "project");
    mkdirSync(project);

    try {
      const app = new Hono();
      const config = loadCoreConfig({
        OPENCODE_DEFAULT_WORKSPACE: root,
        OMNI_WORKSPACE_ROOTS: root,
      });

      const createdWorkspaces: string[] = [];
      const patchedWorkspaces: Array<{ id: string; path: string }> = [];
      const session = {
        id: "11111111-1111-1111-1111-111111111111",
        mode: "code",
        title: "Session",
        workspacePath: root,
        mastraThreadId: null,
        opencodeSessionId: null,
        modelTier: "local",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const deps = {
        config,
        embedder: {},
        store: {
          createSession: async (input: { workspacePath: string }) => {
            createdWorkspaces.push(input.workspacePath);
            return { ...session, workspacePath: input.workspacePath };
          },
          updateSessionWorkspace: async (id: string, workspacePath: string) => {
            patchedWorkspaces.push({ id, path: workspacePath });
            return { ...session, id, workspacePath };
          },
        },
        modelRouter: { normalizeTier: (tier: string) => tier },
        mcpHub: { listTools: () => [] },
        bus: { emit: () => {}, activeConnectionCount: () => 0 },
        opencodeEngine: {},
        memoryBridge: {},
        approvalGate: {},
        turns: {},
        discardPartialOnStop: new Set<string>(),
      };

      registerCoreRoutes(app, "/api/mastra/matrix", deps as never);

      // Unset workspace falls back to the (allowed) default workspace.
      const fallback = await app.request("/api/mastra/matrix/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "code" }),
      });
      expect(fallback.status).toBe(201);
      expect(createdWorkspaces.at(-1)).toBe(root);

      // An allowed explicit workspace is stored resolved.
      const ok = await app.request("/api/mastra/matrix/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "code", workspacePath: project }),
      });
      expect(ok.status).toBe(201);
      expect(createdWorkspaces.at(-1)).toBe(project);

      // Creating a session outside the roots is denied.
      const deniedCreate = await app.request("/api/mastra/matrix/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "code", workspacePath: outside }),
      });
      expect(deniedCreate.status).toBe(403);

      // Patching an existing session to an outside directory is denied.
      const deniedPatch = await app.request(`/api/mastra/matrix/sessions/${session.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspacePath: "/etc" }),
      });
      expect(deniedPatch.status).toBe(403);
      expect(patchedWorkspaces).toHaveLength(0);

      // Patching to an allowed directory still works.
      const okPatch = await app.request(`/api/mastra/matrix/sessions/${session.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ workspacePath: project }),
      });
      expect(okPatch.status).toBe(200);
      expect(patchedWorkspaces.at(-1)?.path).toBe(project);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("GET /api/mastra/matrix/opencode/mcp rejects workspaces outside the roots", async () => {
    const root = mkdtempSync(join(tmpdir(), "matrix-mcp-api-root-"));
    const outside = mkdtempSync(join(tmpdir(), "matrix-mcp-api-outside-"));

    try {
      const app = new Hono();
      const config = loadCoreConfig({
        OPENCODE_DEFAULT_WORKSPACE: root,
        OMNI_WORKSPACE_ROOTS: root,
      });

      const listedWorkspaces: Array<string | undefined> = [];
      const deps = {
        config,
        embedder: {},
        store: {},
        modelRouter: {},
        mcpHub: { listTools: () => [] },
        bus: { emit: () => {}, activeConnectionCount: () => 0 },
        opencodeEngine: {
          listMcpServers: async (workspacePath?: string) => {
            listedWorkspaces.push(workspacePath);
            return [];
          },
        },
        memoryBridge: {},
        approvalGate: {},
        turns: {},
        discardPartialOnStop: new Set<string>(),
      };

      registerCoreRoutes(app, "/api/mastra/matrix", deps as never);

      // No workspace query -> OpenCode default location, never an attacker path.
      const noArg = await app.request("/api/mastra/matrix/opencode/mcp");
      expect(noArg.status).toBe(200);
      expect(listedWorkspaces.at(-1)).toBeUndefined();

      // Allowed workspace is forwarded.
      const ok = await app.request(
        `/api/mastra/matrix/opencode/mcp?workspace=${encodeURIComponent(root)}`,
      );
      expect(ok.status).toBe(200);
      expect(listedWorkspaces.at(-1)).toBe(root);

      // Outside directories (and traversal like /etc) are rejected 403 and
      // never reach the OpenCode client.
      const denied = await app.request(
        `/api/mastra/matrix/opencode/mcp?workspace=${encodeURIComponent(outside)}`,
      );
      expect(denied.status).toBe(403);
      const deniedEtc = await app.request(
        `/api/mastra/matrix/opencode/mcp?workspace=${encodeURIComponent("/etc")}`,
      );
      expect(deniedEtc.status).toBe(403);
      expect(listedWorkspaces).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
