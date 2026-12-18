import { describe, expect, test } from "bun:test";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import { classifyOpenCodeErrorStatus } from "../src/opencode/client/error-status.ts";
import type { OpenCodeClient } from "../src/opencode/client/sdk.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";

const NOW = new Date("2024-01-01T00:00:00.000Z").toISOString();

function makeSession(overrides?: Partial<Session>): Session {
  return {
    id: "matrix-session-1",
    mode: "code",
    title: "OpenCode operations",
    workspacePath: "/workspace",
    mastraThreadId: null,
    opencodeSessionId: "ses_remote_1",
    modelTier: "cloud-fast",
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

function makeEngine(client: OpenCodeClient): OpenCodeV2Engine {
  const engine = new OpenCodeV2Engine({
    config: loadCoreConfig({ OPENCODE_SERVER_URL: "http://127.0.0.1:9" }),
  } as never);
  Object.assign(engine, { resolveClient: async () => client });
  return engine;
}

describe("OpenCodeV2Engine SDK operations", () => {
  test("discovers commands, skills, references and files with Matrix DTO filtering", async () => {
    const inputs: Array<{ api: string; input: unknown }> = [];
    const client = {
      server: { info: async () => ({ version: "2.5.1" }) },
      command: {
        list: async (input: unknown) => {
          inputs.push({ api: "command.list", input });
          return {
            data: [{ name: "review", description: "Review", extra: "hidden" }],
          };
        },
      },
      skill: {
        list: async (input: unknown) => {
          inputs.push({ api: "skill.list", input });
          return {
            data: [
              {
                id: "skill-1",
                name: "tdd",
                description: "Test first",
                autoinvoke: true,
                path: "/workspace/.opencode/skills/tdd/SKILL.md",
                content: "# TDD",
                extra: "hidden",
              },
            ],
          };
        },
      },
      experimental: {
        skill: {
          file: async (input: unknown) => {
            inputs.push({ api: "skill.file", input });
            return new TextEncoder().encode("# Guide");
          },
        },
        file: {
          write: async (input: unknown) => {
            inputs.push({ api: "file.write", input });
            return { data: { path: "/workspace/new.txt", extra: "hidden" } };
          },
        },
      },
      reference: {
        list: async (input: unknown) => {
          inputs.push({ api: "reference.list", input });
          return {
            data: [
              {
                name: "docs",
                path: "/workspace/docs",
                source: { type: "local", path: "/workspace/docs" },
                extra: "hidden",
              },
            ],
          };
        },
      },
      file: {
        find: async (input: unknown) => {
          inputs.push({ api: "file.find", input });
          return { data: [{ path: "src/index.ts", type: "file", extra: "hidden" }] };
        },
        list: async (input: unknown) => {
          inputs.push({ api: "file.list", input });
          return { data: [{ path: "src", type: "directory", extra: "hidden" }] };
        },
        read: async (input: unknown) => {
          inputs.push({ api: "file.read", input });
          return new TextEncoder().encode("hello");
        },
      },
    } as unknown as OpenCodeClient;
    const engine = makeEngine(client);

    expect(await engine.listCommands("/workspace")).toEqual([
      { name: "review", description: "Review" },
    ]);
    expect(await engine.listSkills("/workspace")).toEqual([
      {
        id: "skill-1",
        name: "tdd",
        description: "Test first",
        autoinvoke: true,
        path: "/workspace/.opencode/skills/tdd/SKILL.md",
        content: "# TDD",
      },
    ]);
    expect(await engine.readSkillFile("skill-1", "guide.md", "/workspace")).toEqual({
      path: "guide.md",
      content: "# Guide",
      encoding: "utf8",
      sizeBytes: 7,
    });
    expect(await engine.listReferences("/workspace")).toEqual([
      { name: "docs", path: "/workspace/docs", source: { type: "local", path: "/workspace/docs" } },
    ]);
    expect(
      await engine.findFiles({
        query: "index",
        type: "file",
        limit: 5,
        workspacePath: "/workspace",
      }),
    ).toEqual([{ path: "src/index.ts", type: "file" }]);
    expect(await engine.listFiles({ path: "src", workspacePath: "/workspace" })).toEqual([
      { path: "src", type: "directory" },
    ]);
    expect(await engine.readFile("README.md", "/workspace")).toEqual({
      path: "README.md",
      content: "hello",
      encoding: "utf8",
      sizeBytes: 5,
    });
    expect(await engine.writeFile("new.txt", "payload", "utf8", "/workspace")).toEqual({
      path: "/workspace/new.txt",
    });

    expect(inputs).toEqual([
      { api: "command.list", input: { location: { directory: "/workspace" } } },
      { api: "skill.list", input: { location: { directory: "/workspace" } } },
      {
        api: "skill.file",
        input: { skillID: "skill-1", path: "guide.md", location: { directory: "/workspace" } },
      },
      { api: "reference.list", input: { location: { directory: "/workspace" } } },
      {
        api: "file.find",
        input: { query: "index", type: "file", limit: 5, location: { directory: "/workspace" } },
      },
      { api: "file.list", input: { path: "src", location: { directory: "/workspace" } } },
      { api: "file.read", input: { path: "README.md", location: { directory: "/workspace" } } },
      {
        api: "file.write",
        input: {
          path: "new.txt",
          payload: new TextEncoder().encode("payload"),
          location: { directory: "/workspace" },
        },
      },
    ]);
  });

  test("lists MCP servers and forwards form/session operations to native SDK methods", async () => {
    const calls: Array<{ api: string; input?: unknown; options?: unknown }> = [];
    const client = {
      mcp: {
        list: async (input: unknown) => {
          calls.push({ api: "mcp.list", input });
          return {
            data: [
              { name: "fs", title: "Filesystem", status: { status: "connected" }, extra: "hidden" },
              { name: "sqlite", status: { status: "disabled" } },
            ],
          };
        },
      },
      session: {
        form: {
          list: async (input: unknown) => {
            calls.push({ api: "form.list", input });
            return [
              {
                id: "form-1",
                sessionID: "ses_remote_1",
                title: "Confirm",
                metadata: { hidden: true },
                fields: [{ id: "answer", type: "text", label: "Answer" }],
              },
            ];
          },
          reply: async (input: unknown) => {
            calls.push({ api: "form.reply", input });
          },
          cancel: async (input: unknown) => {
            calls.push({ api: "form.cancel", input });
          },
        },
        update: async (input: unknown) => {
          calls.push({ api: "session.update", input });
        },
        remove: async (input: unknown, options?: unknown) => {
          calls.push({ api: "session.remove", input, options });
        },
      },
    } as unknown as OpenCodeClient;
    const engine = makeEngine(client);
    const session = makeSession();

    expect(await engine.listMcpServers("/workspace")).toEqual([
      { name: "fs", title: "Filesystem", status: "connected" },
      { name: "sqlite", status: "disabled" },
    ]);
    expect(await engine.listForms(session)).toEqual([
      {
        id: "form-1",
        sessionId: session.id,
        title: "Confirm",
        fields: [{ id: "answer", type: "text", label: "Answer" }],
      },
    ]);
    await engine.replyForm(session, "form-1", { answer: "yes" });
    await engine.cancelForm(session, "form-1", "no longer needed");
    await engine.cancelForm(session, "form-2");
    await engine.syncSessionTitle(session, "Renamed");
    await engine.removeRemoteSession(session);

    expect(calls).toEqual([
      { api: "mcp.list", input: { location: { directory: "/workspace" } } },
      { api: "form.list", input: { sessionID: "ses_remote_1" } },
      {
        api: "form.reply",
        input: { sessionID: "ses_remote_1", formID: "form-1", answer: { answer: "yes" } },
      },
      {
        api: "form.cancel",
        input: { sessionID: "ses_remote_1", formID: "form-1", message: "no longer needed" },
      },
      { api: "form.cancel", input: { sessionID: "ses_remote_1", formID: "form-2" } },
      { api: "session.update", input: { sessionID: "ses_remote_1", title: "Renamed" } },
      {
        api: "session.remove",
        input: { sessionID: "ses_remote_1" },
        options: expect.objectContaining({ signal: expect.any(AbortSignal) }),
      },
    ]);
  });

  test("maps native OpenCode SDK error tags to HTTP statuses", () => {
    expect(classifyOpenCodeErrorStatus({ _tag: "SessionNotFoundError" })).toBe(404);
    expect(classifyOpenCodeErrorStatus({ _tag: "SkillNotFoundError" })).toBe(404);
    expect(classifyOpenCodeErrorStatus({ _tag: "ConflictError" })).toBe(409);
    expect(classifyOpenCodeErrorStatus({ _tag: "ServiceUnavailableError" })).toBe(503);
  });

  test("degrades discovery and form errors without leaking SDK failures", async () => {
    const client = {
      command: {
        list: async () => {
          throw new Error("offline");
        },
      },
      skill: {
        list: async () => {
          throw new Error("offline");
        },
      },
      reference: {
        list: async () => {
          throw new Error("offline");
        },
      },
      mcp: {
        list: async () => {
          throw new Error("offline");
        },
      },
      session: {
        form: {
          list: async () => {
            throw new Error("offline");
          },
        },
      },
    } as unknown as OpenCodeClient;
    const engine = makeEngine(client);
    const session = makeSession();

    expect(await engine.listCommands("/workspace")).toEqual([]);
    expect(await engine.listSkills("/workspace")).toEqual([]);
    expect(await engine.listReferences("/workspace")).toEqual([]);
    expect(await engine.listMcpServers("/workspace")).toEqual([]);
    expect(await engine.listForms(session)).toEqual([]);
  });
});
