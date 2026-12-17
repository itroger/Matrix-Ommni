import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { ClientError } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { OpenCodeV2Engine } from "../src/engines/opencode-engine.ts";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeEngine(options: { url: string; workspaceRoot?: string }): OpenCodeV2Engine {
  return new OpenCodeV2Engine({
    config: loadCoreConfig({
      OPENCODE_ENABLED: "true",
      OPENCODE_SERVER_URL: options.url,
      ...(options.workspaceRoot ? { OMNI_WORKSPACE_ROOTS: options.workspaceRoot } : {}),
    }),
  } as never);
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing server address");
  return { url: `http://127.0.0.1:${address.port}`, server };
}

async function closedPortUrl(): Promise<string> {
  const { url, server } = await listen((_req, res) => res.end());
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  cleanup.pop();
  return url;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function serverInfo() {
  return {
    version: "2.5.1",
    pid: process.pid,
    urls: [],
    paths: { tmp: tmpdir() },
  };
}

describe("OpenCode service discovery error classification", () => {
  test("real 401 auth failure from configured server never triggers service discovery or local fallback", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-open-discovery-")));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const { url } = await listen((req, res) => {
      if (req.url?.startsWith("/api/info")) {
        json(res, 401, { _tag: "UnauthorizedError", message: "Unauthorized" });
        return;
      }
      json(res, 404, { _tag: "NotFoundError", message: "unexpected request" });
    });
    const discover = spyOn(Service, "discover").mockResolvedValue({
      url: "http://127.0.0.1:1",
      auth: undefined,
    });
    cleanup.push(() => discover.mockRestore());

    const engine = makeEngine({ url, workspaceRoot: root });
    await expect(engine.findFiles({ query: "ok", workspacePath: root })).rejects.toMatchObject({
      _tag: "UnauthorizedError",
    });
    expect(discover).not.toHaveBeenCalled();
  });

  test("non-discovery errors surface unchanged without switching instances", async () => {
    const cases: unknown[] = [
      Object.assign(new Error("Forbidden: socket unavailable"), { _tag: "ForbiddenError" }),
      Object.assign(new Error("Unauthorized: service unavailable"), { _tag: "UnauthorizedError" }),
      Object.assign(new Error("Invalid request: ECONNREFUSED"), { _tag: "InvalidRequestError" }),
      Object.assign(new Error("not found: service unavailable"), { _tag: "FileNotFoundError" }),
      Object.assign(new Error("location not found"), { _tag: "LocationNotFoundError" }),
      new ClientError("UnexpectedStatus", { cause: { status: 500 }, detail: "500" }),
      new ClientError("Transport", { cause: new Error("unknown socket failure") }),
      new ClientError("Transport", {
        cause: Object.assign(new Error("aborted"), { name: "AbortError" }),
      }),
      Object.assign(new Error("ECONNREFUSED service unavailable"), { _tag: "UnknownError" }),
    ];
    const discover = spyOn(Service, "discover").mockResolvedValue({
      url: "http://127.0.0.1:1",
      auth: undefined,
    });
    cleanup.push(() => discover.mockRestore());

    for (const error of cases) {
      discover.mockClear();
      const engine = makeEngine({ url: "http://127.0.0.1:9" });
      Object.assign(engine, {
        configuredClient: {
          server: {
            info: async () => {
              throw error;
            },
          },
        },
      });
      const resolve = (engine as unknown as { resolveClient: () => Promise<unknown> })
        .resolveClient;
      await expect(resolve.call(engine)).rejects.toBe(error);
      expect(discover).not.toHaveBeenCalled();
    }
  });

  test("connection failure, service unavailable, and probe timeout may enter discovery", async () => {
    const cases: unknown[] = [
      new ClientError("Transport", {
        cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
      }),
      new ClientError("Transport", { cause: new Error("connect ECONNREFUSED") }),
      Object.assign(new Error("service unavailable"), { _tag: "ServiceUnavailableError" }),
      new ClientError("UnexpectedStatus", { cause: { status: 503 }, detail: "503" }),
      new ClientError("Transport", {
        cause: Object.assign(new Error("The operation timed out."), { name: "TimeoutError" }),
      }),
    ];
    const discover = spyOn(Service, "discover").mockResolvedValue({
      url: "http://127.0.0.1:1",
      auth: undefined,
    });
    cleanup.push(() => discover.mockRestore());

    for (const error of cases) {
      discover.mockClear();
      const engine = makeEngine({ url: "http://127.0.0.1:9" });
      Object.assign(engine, {
        configuredClient: {
          server: {
            info: async () => {
              throw error;
            },
          },
        },
      });
      const resolve = (engine as unknown as { resolveClient: () => Promise<unknown> })
        .resolveClient;
      await expect(resolve.call(engine)).resolves.toBeDefined();
      expect(discover).toHaveBeenCalledTimes(1);
    }
  });

  test("real connection failure discovers a healthy alternative for file search", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "matrix-open-discovery-")));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const configuredUrl = await closedPortUrl();
    const { url: discoveredUrl } = await listen((req, res) => {
      if (req.url?.startsWith("/api/info")) {
        json(res, 200, serverInfo());
        return;
      }
      if (req.url?.startsWith("/api/fs/find")) {
        json(res, 200, { data: [{ path: "remote.ts", type: "file" }] });
        return;
      }
      json(res, 404, { _tag: "NotFoundError", message: "unexpected request" });
    });
    const discover = spyOn(Service, "discover").mockResolvedValue({
      url: discoveredUrl,
      auth: undefined,
    });
    cleanup.push(() => discover.mockRestore());

    const engine = makeEngine({ url: configuredUrl, workspaceRoot: root });
    expect(await engine.findFiles({ query: "remote", workspacePath: root })).toEqual([
      { path: "remote.ts", type: "file" },
    ]);
    expect(discover).toHaveBeenCalledTimes(1);
  });
});
