import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { Hono } from "hono";
import { fileSuggestions } from "../src/mastra/workspace/file-suggestions.ts";
import { ClientError, type OpenCodeClient } from "../src/opencode/client/sdk.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";
import { registerCapabilityRoutes } from "../src/routes/capability-routes.ts";

const roots: string[] = [];

function makeFixture(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-file-search-")));
  roots.push(root);
  mkdirSync(join(root, "src", "deep"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  mkdirSync(join(root, ".hidden"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "src", "ok.ts"), "export const ok = true;\n");
  writeFileSync(join(root, "src", "中文.ts"), "export const zh = true;\n");
  writeFileSync(join(root, "src", "deep", "target.ts"), "export const target = true;\n");
  writeFileSync(join(root, "docs", "guide.md"), "# Guide\n");
  writeFileSync(join(root, "README.md"), "# Root\n");
  writeFileSync(join(root, ".hidden", "secret.ts"), "hidden");
  writeFileSync(join(root, "node_modules", "pkg", "index.ts"), "dependency");
  writeFileSync(join(root, ".env"), "SECRET=1");
  symlinkSync(join(root, "src", "ok.ts"), join(root, "src", "link.ts"));
  symlinkSync(join(root, "src", "deep"), join(root, "src", "linkdir"));
  return root;
}

function makeEngine(options?: {
  enabled?: boolean;
  client?: OpenCodeClient;
  resolveError?: Error;
  checkHealth?: () => Promise<unknown>;
}): OpenCodeV2Engine {
  const engine = new OpenCodeV2Engine({
    config: loadCoreConfig({
      OPENCODE_ENABLED: options?.enabled === false ? "false" : "true",
      OPENCODE_SERVER_URL: "http://127.0.0.1:9",
      OMNI_WORKSPACE_ROOTS: roots.join(","),
    }),
  } as never);
  if (options?.client || options?.resolveError) {
    Object.assign(engine, {
      resolveClient: async () => {
        if (options.resolveError) throw options.resolveError;
        return options.client;
      },
    });
  }
  if (options?.checkHealth) {
    Object.assign(engine, { checkHealth: options.checkHealth });
  }
  return engine;
}

function makeClient(overrides: {
  find?: (input: Record<string, unknown>) => Promise<unknown>;
  list?: (input: Record<string, unknown>) => Promise<unknown>;
}): OpenCodeClient {
  return {
    file: {
      find: async (input: Record<string, unknown>) => {
        if (!overrides.find) throw new Error("unexpected file.find");
        return overrides.find(input);
      },
      list: async (input: Record<string, unknown>) => {
        if (!overrides.list) throw new Error("unexpected file.list");
        return overrides.list(input);
      },
    },
  } as unknown as OpenCodeClient;
}

function sorted(entries: Array<{ path: string; type: string }>) {
  return [...entries].sort((a, b) => a.path.localeCompare(b.path));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("unified OpenCode / Mastra workspace file search", () => {
  test("Mastra LocalFilesystem fallback lists, filters, searches, and limits safely", async () => {
    const root = makeFixture();

    const listed = await fileSuggestions(root, {});
    expect(listed.map((entry) => entry.path).sort()).toEqual(["README.md", "docs", "src"]);
    expect(listed.some((entry) => entry.path.includes("node_modules"))).toBe(false);
    expect(listed.some((entry) => entry.path.startsWith("."))).toBe(false);
    expect(listed.some((entry) => entry.path.includes("link"))).toBe(false);

    expect(await fileSuggestions(root, { query: "中文" })).toEqual([
      { path: "src/中文.ts", type: "file" },
    ]);
    expect(await fileSuggestions(root, { query: "target" })).toEqual([
      { path: "src/deep/target.ts", type: "file" },
    ]);
    expect(
      (await fileSuggestions(root, { query: "src", type: "directory" })).map((entry) => entry.path),
    ).toEqual(["src", "src/deep"]);
    expect((await fileSuggestions(root, { query: "SECRET" })).map((entry) => entry.path)).toEqual(
      [],
    );
    expect((await fileSuggestions(root, { query: ".", limit: 2 })).length).toBeLessThanOrEqual(2);
    expect((await fileSuggestions(root, { query: "src", limit: 1 })).length).toBe(1);

    const emptyQuery = await fileSuggestions(root, { query: "" });
    expect(emptyQuery.map((entry) => entry.path).sort()).toEqual(["README.md", "docs", "src"]);

    await expect(fileSuggestions(root, { path: ".." })).rejects.toThrow();
    expect(await fileSuggestions(root, { path: ".hidden" })).toEqual([]);
    await expect(fileSuggestions(root, { path: "src/linkdir" })).rejects.toThrow();

    const missingRoot = join(root, "missing-root");
    expect(await fileSuggestions(missingRoot, {})).toEqual([]);
    expect(existsSync(missingRoot)).toBe(false);
  });

  test("OpenCode find/list results are DTO-filtered and match local fallback protocol", async () => {
    const root = makeFixture();
    const remoteFindInputs: Array<Record<string, unknown>> = [];
    const remoteListInputs: Array<Record<string, unknown>> = [];
    const remoteEntries = [
      { path: "src", type: "directory", extra: "hidden" },
      { path: "src/ok.ts", type: "file", extra: "hidden" },
      { path: "src/中文.ts", type: "file" },
      { path: "src/deep", type: "directory" },
      { path: "src/deep/target.ts", type: "file" },
      { path: "src/link.ts", type: "file" },
      { path: "src/.env", type: "file" },
      { path: "node_modules/pkg/index.ts", type: "file" },
      { path: "../outside.ts", type: "file" },
      { path: "/etc/passwd", type: "file" },
    ];
    const client = makeClient({
      find: async (input) => {
        remoteFindInputs.push(input);
        return {
          data: remoteEntries.filter((entry) => !input.type || entry.type === input.type),
        };
      },
      list: async (input) => {
        remoteListInputs.push(input);
        return {
          data: input.path
            ? [{ path: "src", type: "directory" }]
            : [
                { path: "src", type: "directory", extra: "hidden" },
                { path: "docs", type: "directory" },
                { path: "README.md", type: "file" },
                { path: ".hidden", type: "directory" },
                { path: ".env", type: "file" },
                { path: "node_modules", type: "directory" },
                { path: "/absolute.ts", type: "file" },
              ],
        };
      },
    });
    const engine = makeEngine({
      client,
      checkHealth: async () => {
        throw new Error("file search must not perform a preflight health check");
      },
    });

    const remoteFound = await engine.findFiles({
      query: "src",
      type: "file",
      limit: 50,
      workspacePath: root,
    });
    expect(remoteFound.every((entry) => Object.keys(entry).sort().join(",") === "path,type")).toBe(
      true,
    );
    expect(sorted(remoteFound)).toEqual(
      sorted(await fileSuggestions(root, { query: "src", type: "file", limit: 50 })),
    );
    expect(remoteFindInputs).toEqual([
      { query: "src", type: "file", limit: 50, location: { directory: root } },
    ]);

    const remoteListed = await engine.listFiles({ workspacePath: root });
    expect(remoteListed.every((entry) => Object.keys(entry).sort().join(",") === "path,type")).toBe(
      true,
    );
    expect(sorted(remoteListed)).toEqual(sorted(await fileSuggestions(root, {})));
    expect(remoteListInputs).toEqual([{ location: { directory: root } }]);

    const remoteListedPath = await engine.listFiles({ path: "src", workspacePath: root });
    expect(remoteListedPath).toEqual([{ path: "src", type: "directory" }]);
    expect(remoteListInputs[1]).toEqual({
      path: "src",
      location: { directory: root },
    });
  });

  test("offline OpenCode falls back to Mastra LocalFilesystem without a health probe", async () => {
    const root = makeFixture();
    const offlineClient = makeClient({
      find: async () => {
        throw new ClientError("Transport", { cause: new Error("connect ECONNREFUSED") });
      },
      list: async () => {
        throw new ClientError("Transport", { cause: new Error("connect ECONNREFUSED") });
      },
    });
    const engine = makeEngine({
      client: offlineClient,
      checkHealth: async () => {
        throw new Error("file search must not perform a preflight health check");
      },
    });

    expect(await engine.findFiles({ query: "target", workspacePath: root })).toEqual(
      await fileSuggestions(root, { query: "target" }),
    );
    expect(await engine.listFiles({ workspacePath: root })).toEqual(
      await fileSuggestions(root, {}),
    );

    let resolved = false;
    const disabled = new OpenCodeV2Engine({
      config: loadCoreConfig({ OPENCODE_ENABLED: "false", OMNI_WORKSPACE_ROOTS: root }),
    } as never);
    Object.assign(disabled, {
      resolveClient: async () => {
        resolved = true;
        throw new Error("should not resolve disabled client");
      },
    });
    expect(await disabled.findFiles({ query: "ok", workspacePath: root })).toEqual([
      { path: "src/ok.ts", type: "file" },
    ]);
    expect(resolved).toBe(false);
  });

  test("permission, invalid-request, and not-found errors never fall back to local files", async () => {
    const root = makeFixture();
    const cases = [
      {
        tag: "ForbiddenError",
        // Natural-language transport tokens must not override a permission error.
        message: "Forbidden: workspace socket unavailable",
        status: 403,
      },
      {
        tag: "UnauthorizedError",
        message: "Unauthorized: service unavailable",
        status: 401,
      },
      {
        tag: "InvalidRequestError",
        message: "Invalid request: socket unavailable",
        status: 400,
      },
      {
        tag: "FileNotFoundError",
        message: "not found: unavailable",
        status: 404,
      },
      {
        tag: "LocationNotFoundError",
        message: "location not found: socket unavailable",
        status: 404,
      },
      {
        tag: "ServiceUnavailableError",
        message: "service unavailable",
        status: "fallback" as const,
      },
    ];
    for (const item of cases) {
      let calls = 0;
      const client = makeClient({
        find: async () => {
          calls += 1;
          if (item.tag === "ServiceUnavailableError") {
            throw Object.assign(new Error(item.message), { _tag: item.tag });
          }
          throw Object.assign(new Error(item.message), { _tag: item.tag });
        },
      });
      const engine = makeEngine({ client });
      if (item.status === "fallback") {
        const entries = await engine.findFiles({ query: "ok", workspacePath: root });
        expect(entries).toEqual([{ path: "src/ok.ts", type: "file" }]);
      } else {
        await expect(engine.findFiles({ query: "ok", workspacePath: root })).rejects.toMatchObject({
          _tag: item.tag,
        });
      }
      expect(calls).toBe(1);
    }
  });

  test("unknown and structured non-transport errors never fall back despite transport-like text", async () => {
    const root = makeFixture();
    const errors = [
      Object.assign(new Error("socket unavailable ECONNREFUSED fetch failed timed out"), {
        _tag: "UnknownError",
      }),
      new ClientError("UnexpectedStatus", { cause: new Error("socket unavailable") }),
    ];
    for (const error of errors) {
      let calls = 0;
      const engine = makeEngine({
        client: makeClient({
          find: async () => {
            calls += 1;
            throw error;
          },
          list: async () => {
            calls += 1;
            throw error;
          },
        }),
      });
      await expect(engine.findFiles({ query: "ok", workspacePath: root })).rejects.toBe(error);
      await expect(engine.listFiles({ workspacePath: root })).rejects.toBe(error);
      expect(calls).toBe(2);
    }
  });

  test("capability and OpenCode fs routes share engine behavior and error statuses", async () => {
    const root = makeFixture();
    const onlineClient = makeClient({
      find: async () => ({
        data: [
          { path: "src/ok.ts", type: "file", extra: "hidden" },
          { path: "src/.env", type: "file" },
        ],
      }),
      list: async () => ({ data: [{ path: "src", type: "directory", extra: "hidden" }] }),
    });
    const onlineEngine = makeEngine({ client: onlineClient });
    const app = new Hono();
    registerCapabilityRoutes(
      app,
      "/api/mastra/matrix",
      loadCoreConfig({
        OMNI_WORKSPACE_ROOTS: root,
        OPENCODE_ENABLED: "true",
        OPENCODE_SERVER_URL: "http://127.0.0.1:9",
      }),
      onlineEngine,
    );
    const base = `/api/mastra/matrix/capabilities/fs`;
    const ws = encodeURIComponent(root);

    const found = await app.request(`${base}/find?workspace=${ws}&query=ok&limit=12`);
    expect(found.status).toBe(200);
    expect(await found.json()).toEqual({ entries: [{ path: "src/ok.ts", type: "file" }] });

    const listed = await app.request(`${base}/list?workspace=${ws}&path=src`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ entries: [{ path: "src", type: "directory" }] });

    expect((await app.request(`${base}/find?workspace=${ws}&query=`)).status).toBe(400);
    expect((await app.request(`${base}/find?workspace=${ws}&query=ok&limit=999`)).status).toBe(400);
    expect((await app.request(`${base}/list?workspace=${ws}&path=../outside`)).status).toBe(403);

    const permissionClient = makeClient({
      find: async () => {
        throw Object.assign(new Error("Forbidden"), { _tag: "ForbiddenError" });
      },
    });
    const permissionApp = new Hono();
    registerCapabilityRoutes(
      permissionApp,
      "/api/mastra/matrix",
      loadCoreConfig({
        OMNI_WORKSPACE_ROOTS: root,
        OPENCODE_ENABLED: "true",
        OPENCODE_SERVER_URL: "http://127.0.0.1:9",
      }),
      makeEngine({ client: permissionClient }),
    );
    expect((await permissionApp.request(`${base}/find?workspace=${ws}&query=ok`)).status).toBe(403);

    const offlineEngine = makeEngine({
      client: makeClient({
        find: async () => {
          throw new ClientError("Transport", { cause: new Error("connect ECONNREFUSED") });
        },
      }),
    });
    const offlineApp = new Hono();
    registerCapabilityRoutes(
      offlineApp,
      "/api/mastra/matrix",
      loadCoreConfig({
        OMNI_WORKSPACE_ROOTS: root,
        OPENCODE_ENABLED: "true",
        OPENCODE_SERVER_URL: "http://127.0.0.1:9",
      }),
      offlineEngine,
    );
    const fallback = await offlineApp.request(`${base}/find?workspace=${ws}&query=中文`);
    expect(fallback.status).toBe(200);
    expect(await fallback.json()).toEqual({
      entries: [{ path: "src/中文.ts", type: "file" }],
    });
  });

  test("large workspaces stay bounded by result limits and scan budget", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-file-budget-")));
    roots.push(root);
    mkdirSync(join(root, "bulk"), { recursive: true });
    for (let i = 0; i < 300; i += 1) {
      writeFileSync(join(root, "bulk", `item-${String(i).padStart(3, "0")}.ts`), "");
    }
    const limited = await fileSuggestions(root, { query: "bulk/item", limit: 25 });
    expect(limited).toHaveLength(25);
    expect(limited.every((entry) => entry.type === "file")).toBe(true);
    expect((await fileSuggestions(root, { query: "not-present" })).length).toBe(0);
  });
});
