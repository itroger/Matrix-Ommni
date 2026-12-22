import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCoreConfig } from "@matrix-agent/core-infra";
import { ClientError, Service } from "../src/opencode/client/sdk.ts";
import { OpenCodeV2Engine } from "../src/opencode/execution/engine.ts";

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeEngine(options: {
  url?: string;
  workspaceRoot?: string;
  autostart?: boolean;
  enabled?: boolean;
  port?: string;
}): OpenCodeV2Engine {
  return new OpenCodeV2Engine({
    config: loadCoreConfig({
      OPENCODE_ENABLED: String(options.enabled ?? true),
      OPENCODE_AUTOSTART: String(options.autostart ?? false),
      OPENCODE_PORT: options.port,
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

function configureServerInfoError(engine: OpenCodeV2Engine, error: unknown): void {
  const connection = (engine as unknown as { connection: { configuredClient: unknown } })
    .connection;
  connection.configuredClient = {
    server: {
      info: async () => {
        throw error;
      },
    },
  };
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

describe("OpenCode shared service without a configured URL", () => {
  for (const autostart of [false, true]) {
    test(`uses SDK directly with autostart=${autostart}`, async () => {
      expect(loadCoreConfig({}).OPENCODE_SERVER_URL).toBeUndefined();
      const { url } = await listen((_req, res) => json(res, 200, serverInfo()));
      const discover = spyOn(Service, "discover").mockResolvedValue({ url, auth: undefined });
      const ensure = spyOn(Service, "ensure").mockResolvedValue({ url, auth: undefined });
      cleanup.push(() => discover.mockRestore(), () => ensure.mockRestore());
      expect(await makeEngine({ autostart }).checkHealth()).toMatchObject({ ok: true, url });
      expect(discover).toHaveBeenCalledTimes(autostart ? 0 : 1);
      expect(ensure).toHaveBeenCalledTimes(autostart ? 1 : 0);
    });
  }

  test("reports a missing shared service without a placeholder address", async () => {
    const discover = spyOn(Service, "discover").mockResolvedValue(undefined);
    cleanup.push(() => discover.mockRestore());
    expect(await makeEngine({}).checkHealth()).toEqual({
      ok: false,
      error: "No shared OpenCode service found",
    });
  });
});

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
      configureServerInfoError(engine, error);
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
      configureServerInfoError(engine, error);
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

describe("OpenCode SDK service lifecycle", () => {
  test("concurrent probes share SDK startup and reuse rotated credentials", async () => {
    const configured = await closedPortUrl();
    let password = "first";
    const { url } = await listen((req, res) => {
      const expected = Buffer.from(`opencode:${password}`).toString("base64");
      if (req.headers.authorization !== `Basic ${expected}`) {
        json(res, 401, { _tag: "UnauthorizedError", message: "Unauthorized" });
        return;
      }
      json(res, 200, serverInfo());
    });
    const ensure = spyOn(Service, "ensure").mockImplementation(async () => {
      await Bun.sleep(50);
      return { url, auth: { type: "basic", username: "opencode", password } };
    });
    cleanup.push(() => ensure.mockRestore());
    const engine = makeEngine({ url: configured, autostart: true });
    const results = await Promise.all([engine.checkHealth(), engine.checkHealth()]);
    expect(results.every((result) => result.ok && result.url === url)).toBe(true);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(ensure.mock.calls[0]?.[0]?.command).toBeUndefined();
    password = "rotated";
    expect((await engine.checkHealth()).ok).toBe(true);
    expect(ensure).toHaveBeenCalledTimes(2);
  });

  test("configured URL wins and auth errors never start another service", async () => {
    const ensure = spyOn(Service, "ensure").mockRejectedValue(new Error("unexpected start"));
    cleanup.push(() => ensure.mockRestore());
    const { url } = await listen((_req, res) => json(res, 200, serverInfo()));
    expect((await makeEngine({ url, autostart: true }).checkHealth()).url).toBe(url);
    const unauthorized = await listen((_req, res) =>
      json(res, 401, { _tag: "UnauthorizedError", message: "Unauthorized" }),
    );
    expect((await makeEngine({ url: unauthorized.url, autostart: true }).checkHealth()).ok).toBe(
      false,
    );
    expect(ensure).not.toHaveBeenCalled();
  });

  test("failed starts surface and can be retried; explicit port only affects new services", async () => {
    const ensure = spyOn(Service, "ensure").mockRejectedValue(new Error("start failed"));
    cleanup.push(() => ensure.mockRestore());
    const engine = makeEngine({ url: await closedPortUrl(), autostart: true, port: "4567" });
    expect((await engine.checkHealth()).error).toBe("start failed");
    expect((await engine.checkHealth()).error).toBe("start failed");
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(ensure.mock.calls[0]?.[0]?.command).toEqual([
      "opencode",
      "serve",
      "--service",
      "--hostname",
      "127.0.0.1",
      "--port",
      "4567",
    ]);
  });

  test("disabled and discovery-only modes never auto-start", async () => {
    const ensure = spyOn(Service, "ensure").mockRejectedValue(new Error("unexpected start"));
    const discover = spyOn(Service, "discover").mockResolvedValue(undefined);
    cleanup.push(
      () => ensure.mockRestore(),
      () => discover.mockRestore(),
    );
    const url = await closedPortUrl();
    expect((await makeEngine({ url, enabled: false, autostart: true }).checkHealth()).ok).toBe(
      false,
    );
    expect(discover).not.toHaveBeenCalled();
    expect((await makeEngine({ url }).checkHealth()).ok).toBe(false);
    expect(discover).toHaveBeenCalledTimes(1);
    expect(ensure).not.toHaveBeenCalled();
  });
});
