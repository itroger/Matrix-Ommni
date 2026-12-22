import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { poll, port, scripts } from "./process.ts";

let dir: string;
let bin: string;
let logs: string;
let env: Record<string, string>;
const read = (name: string) => readFileSync(join(dir, name), "utf8");
const stub = (name: string, body: string) =>
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}`, { mode: 0o755 });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "matrix stack "));
  bin = join(dir, ".bun/bin");
  logs = join(dir, "logs");
  mkdirSync(bin, { recursive: true });
  cpSync(scripts, join(dir, "infra/scripts"), { recursive: true });
  cpSync(import.meta.dir, join(dir, "ts-stack/scripts/stack"), { recursive: true });
  env = { HOME: dir, PATH: "/usr/bin:/bin", LOG_DIR: logs, REAL_BUN: process.execPath };
  for (const name of [
    "pgrep",
    "lsof",
    "security",
    "open",
    "osascript",
    "pkill",
    "brew",
    "launchctl",
    "pg_isready",
  ]) {
    stub(name, `echo "$0 $*" >> "$HOME/events"\n${name === "pgrep" ? "exit 1" : "exit 0"}`);
  }
  stub("opencode", 'echo "$*" > "$HOME/opencode-args"');
  stub(
    "bun",
    `if [[ "$1" == --no-env-file ]]; then exec "$REAL_BUN" "$@"; fi
echo "$*" >> "$HOME/commands"
if [[ "$2" == build ]]; then mkdir -p dist; echo staged > dist/index.html; exit 0; fi
if [[ "$3" == */apps/cli ]]; then exit 0; fi
exec "$REAL_BUN" "$HOME/fake.ts" "$@"`,
  );
  stub(
    "model",
    `if [[ "$1" == -c ]]; then exit 0; fi
exec "$REAL_BUN" "$HOME/fake.ts" "$@"`,
  );
  writeFileSync(
    join(dir, "fake.ts"),
    `
import {appendFileSync} from "node:fs";
const args=Bun.argv.slice(2);
const port=Number(args.includes("--port")?args[args.indexOf("--port")+1]:args[0].endsWith("server.py")?process.env.MLX_IMAGE_PORT:process.env.OMNI_PORT);
console.log(JSON.stringify(args));
Bun.serve({hostname:"127.0.0.1",port,async fetch(req){
  appendFileSync(process.env.HOME+"/requests",new URL(req.url).pathname+" "+await req.text()+"\\n");
  if (new URL(req.url).pathname === "/v1/responses")
    return Response.json({object:"response",status:"completed",error:null});
  return Response.json({engine:"mlx-swift",loaded:true,model:"Muse-Glimmer"});
}});
setTimeout(()=>process.exit(),30000);
`,
  );
  writeFileSync(
    join(dir, ".env"),
    'MATRIX_MLX_SWIFT_BIN_OVERRIDE="$HOME/.bun/bin/model"\nMATRIX_PYTHON="$MATRIX_MLX_SWIFT_BIN_OVERRIDE"\n',
  );
});

async function invoke(script: string, ...args: string[]) {
  const child = Bun.spawn(["/bin/bash", join(dir, "infra/scripts", `${script}.sh`), ...args], {
    cwd: dir,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, out, err] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (code !== 0) throw new Error(out + err);
  return out;
}

afterEach(async () => {
  try {
    await invoke("stop-all");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function unusedPort() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const p = String(server.port);
  server.stop(true);
  return p;
}

test("reject invalid ports before looking up listeners", () => {
  for (const value of ["0", "-1", "65536", "80,443", "abc"])
    expect(() => port(value, 3000)).toThrow();
  expect(port("", 3000)).toBe(3000);
});

test("legacy restarts keep model arguments intact, probe generation and support lazy VLM", async () => {
  env.MLX_PORT = unusedPort();
  env.MLX_VLM_PORT = unusedPort();
  env.MLX_MAX_BODY_BYTES = "1234";
  await invoke("restart-mlx", 'test "model"');
  expect(JSON.parse(read("logs/mlx-lm.log"))).toEqual([
    "text",
    "--model",
    'test "model"',
    "--host",
    "127.0.0.1",
    "--port",
    env.MLX_PORT,
    "--max-tokens",
    "8192",
    "--max-body-bytes",
    "1234",
  ]);
  expect(read("requests")).toContain("/v1/responses");
  await invoke("restart-mlx", "Muse_Glimmer", "--lazy");
  expect(read("logs/mlx-vlm.log")).toContain("--no-preload");
  expect(read("requests").match(/\/v1\/responses/g)).toHaveLength(1);
  await invoke("restart-vlm", "other");
  expect(read("requests")).toContain('"model":"other"');
}, 15000);

test("first Swift build records the checkout before incremental builds", async () => {
  env.PATH = `${bin}:/usr/bin:/bin`;
  const pkg = join(dir, "apple-stack/MLXSwiftServer");
  mkdirSync(pkg, { recursive: true });
  stub("swift", 'mkdir -p "$HOME/apple-stack/MLXSwiftServer/.build/out"');
  await invoke("build-mlx-swift");
  expect(read("apple-stack/MLXSwiftServer/.build/.matrix-checkout-root").trim()).toBe(pkg);
  expect(await invoke("build-mlx-swift")).not.toContain("Cleaning");
});

test("stale Swift build outputs are cleaned after checkout relocation", async () => {
  env.PATH = `${bin}:/usr/bin:/bin`;
  const pkg = join(dir, "apple-stack/MLXSwiftServer");
  mkdirSync(join(pkg, ".build/out"), { recursive: true });
  mkdirSync(join(pkg, ".build/checkouts/keep"), { recursive: true });
  writeFileSync(join(pkg, ".build/out/stale"), "old");
  writeFileSync(join(pkg, ".build/manifest.pif"), "old");
  stub("swift", 'echo "swift $*" >> "$HOME/swift-events"');
  const first = await invoke("build-mlx-swift");
  expect(first).toContain("Cleaning Swift build outputs");
  expect(existsSync(join(pkg, ".build/out"))).toBe(false);
  expect(existsSync(join(pkg, ".build/checkouts/keep"))).toBe(true);
  expect(readFileSync(join(pkg, ".build/.matrix-checkout-root"), "utf8").trim()).toBe(pkg);
  mkdirSync(join(pkg, ".build/out"), { recursive: true });
  const second = await invoke("build-mlx-swift");
  expect(second).not.toContain("Cleaning");
  expect(existsSync(join(pkg, ".build/out"))).toBe(true);
  expect(read("swift-events").trim().split("\n")).toHaveLength(2);
});

test("restarting a model stops a still-loading process that has not bound its port", async () => {
  env.MLX_VLM_PORT = unusedPort();
  writeFileSync(join(dir, "blocker"), '#!/bin/bash\ntrap "" TERM\nwhile :; do sleep 0.1; done\n', {
    mode: 0o755,
  });
  const dummy = Bun.spawn([join(dir, "blocker")], {
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    await Bun.sleep(100);
    mkdirSync(logs, { recursive: true });
    const started = Bun.spawnSync(["ps", "-p", String(dummy.pid), "-o", "lstart="], {
      env: { ...env, LC_ALL: "C" },
    })
      .stdout.toString()
      .trim();
    expect(started).toBeTruthy();
    writeFileSync(join(logs, "mlx-vlm.pid"), String(dummy.pid));
    writeFileSync(join(logs, "mlx-vlm.owner"), `${dummy.pid} ${env.MLX_VLM_PORT} ${started}\n`);
    await invoke("restart-vlm", "other");
    expect(
      await poll(
        () => {
          try {
            process.kill(dummy.pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        20,
        50,
      ),
    ).toBe(true);
  } finally {
    try {
      dummy.kill("SIGKILL");
    } catch {}
  }
}, 10000);

test("embeddings and imagegen use overrides and persist after wrapper exits", async () => {
  env.MLX_EMBEDDING_PORT = unusedPort();
  env.EMBEDDING_DIMENSIONS = "768";
  env.MLX_IMAGE_PORT = unusedPort();
  await invoke("restart-embeddings", "embedding");
  expect(read("logs/mlx-embeddings.log")).toContain('"--dimensions","768"');
  await invoke("restart-imagegen");
  expect(read("logs/mlx-imagegen.log")).toContain("infra/mlx-imagegen/server.py");
  expect((await fetch(`http://127.0.0.1:${env.MLX_IMAGE_PORT}/health`)).ok).toBe(true);
}, 10000);

test("up reuses a text model when the Responses probe hits its token limit", async () => {
  let probes = 0;
  const health = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname !== "/v1/responses")
        return Response.json({ engine: "mlx-swift", loaded: true });
      probes++;
      return Response.json({
        object: "response",
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        error: null,
      });
    },
  });
  try {
    const p = String(health.port);
    Object.assign(env, {
      MLX_BOOT_MODEL: "text",
      MLX_PORT: p,
      MLX_VLM_PORT: p,
      MLX_EMBEDDING_PORT: p,
      MLX_IMAGE_PORT: p,
      OMNI_PORT: unusedPort(),
      MATRIX_SKIP_WEB: "1",
      MATRIX_SKIP_MACOS: "1",
      MATRIX_SKIP_CLI: "1",
      OPENCODE_ENABLED: "false",
    });
    stub("model", "exit 1");
    await invoke("start-all");
    expect(probes).toBe(1);
    expect(existsSync(join(logs, "mlx-lm.log"))).toBe(false);
  } finally {
    health.stop(true);
  }
}, 15000);

test("up reuses healthy models, passes CLI arguments, restarts server and cleans PID files", async () => {
  const health = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ engine: "mlx-swift", model: "Muse-Glimmer", loaded: true }),
  });
  try {
    const p = String(health.port);
    Object.assign(env, {
      MLX_BOOT_MODEL: "Muse-Glimmer",
      MLX_VLM_PORT: p,
      MLX_EMBEDDING_PORT: p,
      MLX_IMAGE_PORT: p,
      OMNI_PORT: unusedPort(),
      WEB_PORT: unusedPort(),
      MATRIX_SKIP_MACOS: "1",
      MATRIX_OPEN_WEB: "0",
      OPENCODE_AUTOSTART: "true",
      OPENCODE_PORT: p,
    });
    await invoke("start-all", "--foo", "bar");
    expect(read("commands")).toContain("apps/cli dev --foo bar");
    expect(read("logs/web.port").trim()).toBe(String(env.WEB_PORT));
    expect(read("events")).not.toContain("/open ");
    expect(existsSync(join(logs, "mlx-vlm.pid"))).toBe(false);
    await invoke("restart-server");
    await invoke("stop-all");
    expect(existsSync(join(logs, "agent-server.pid"))).toBe(false);
    expect(existsSync(join(logs, "web.port"))).toBe(false);
    expect(
      await poll(
        async () => !(await fetch(`http://127.0.0.1:${env.OMNI_PORT}`).catch(() => null)),
        10,
        50,
      ),
    ).toBe(true);
  } finally {
    health.stop(true);
  }
}, 15000);

test("authenticated OpenCode stays running, optional image failure and skipped clients do not block startup", async () => {
  const health = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/api/info") return new Response(null, { status: 401 });
      return Response.json({ engine: "mlx-swift", model: "Muse-Glimmer", loaded: true });
    },
  });
  try {
    stub("security", 'echo "$*" > "$HOME/security-args"; cat > "$HOME/security-input"');
    stub("model", "exit 1");
    const p = String(health.port);
    Object.assign(env, {
      MLX_BOOT_MODEL: "Muse-Glimmer",
      MLX_VLM_PORT: p,
      MLX_EMBEDDING_PORT: p,
      MLX_IMAGE_PORT: unusedPort(),
      OMNI_PORT: unusedPort(),
      MATRIX_SKIP_WEB: "1",
      MATRIX_SKIP_MACOS: "1",
      MATRIX_SKIP_CLI: "1",
      OPENCODE_AUTOSTART: "true",
      OPENCODE_PORT: p,
      OPENCODE_SERVER_PASSWORD: "test",
      OMNI_AUTH_TOKEN: 'test"secret',
    });
    await invoke("start-all");
    expect(read("security-args").trim()).toBe("-i -q");
    expect(read("security-input")).toContain('test\\"secret');
    expect(existsSync(join(dir, "opencode-args"))).toBe(false);
    expect(read("commands").trim().split("\n")).toHaveLength(1);
    expect(existsSync(join(logs, "mlx-imagegen.pid"))).toBe(false);
    delete env.OPENCODE_SERVER_PASSWORD;
    await invoke("start-all");
    expect(existsSync(join(dir, "opencode-args"))).toBe(false);
    expect((await fetch(`http://127.0.0.1:${p}/api/info`)).status).toBe(401);
  } finally {
    health.stop(true);
  }
}, 15000);

test("bundle stages assets, skips current inputs, and supports forced rebuild", async () => {
  const ts = join(dir, "ts-stack");
  for (const name of ["apps/webview", "packages/markdown-renderer", "packages/shared-types"]) {
    mkdirSync(join(ts, name, "src"), { recursive: true });
    writeFileSync(join(ts, name, "package.json"), "{}");
  }
  for (const file of [
    "apps/webview/index.html",
    "apps/webview/vite.config.ts",
    "tsconfig.base.json",
    "bun.lock",
  ])
    writeFileSync(join(ts, file), "");
  mkdirSync(join(ts, "node_modules"));
  await invoke("build-webview-bundle");
  expect(
    read("apple-stack/macOS-App/Sources/MatrixAgentMac/Resources/WebAssets/index.html").trim(),
  ).toBe("staged");
  expect(await invoke("build-webview-bundle")).toContain("up to date");
  await Bun.sleep(30);
  writeFileSync(join(ts, "packages/markdown-renderer/src/change.ts"), "");
  expect(await invoke("build-webview-bundle")).toContain("bundle ready");
  env.MATRIX_FORCE_WEBVIEW_BUILD = "1";
  await invoke("build-webview-bundle");
  expect(read("commands").match(/run build/g)).toHaveLength(3);
});

function launchdFixture() {
  cpSync(join(scripts, "../launchd"), join(dir, "infra/launchd"), { recursive: true });
  env.PATH = `${bin}:/usr/bin:/bin`;
  writeFileSync(join(dir, ".env"), "exit 42\n");
  stub("swift", 'echo "swift $*" >> "$HOME/events"');
  // Exercise the real macOS validator where available, never the system launchctl.
  stub(
    "plutil",
    'echo "lint $*" >> "$HOME/events"\nif [[ -x /usr/bin/plutil ]]; then exec /usr/bin/plutil "$@"; fi',
  );
  return "Library/LaunchAgents/com.matrix-agent.";
}

test("launchd validates both templates, builds release and reloads each service in order", async () => {
  const prefix = launchdFixture();
  await invoke("install-launchd");
  const server = read(`${prefix}server.plist`);
  const mlx = read(`${prefix}mlx-lm.plist`);
  expect(server).toContain(join(bin, "bun"));
  expect(server).toContain(`${dir}/ts-stack`);
  expect(server).toContain("@matrix-agent/agent-server");
  expect(mlx).toContain(`${dir}/apple-stack/MLXSwiftServer/.build/release/mlx-swift-server`);
  expect(mlx).toContain(`${dir}/Library/Logs/matrix-agent/mlx-lm.stderr.log`);
  expect(server + mlx).not.toMatch(/__[A-Z_]+__/);
  const events = read("events").trim().split("\n");
  expect(events.slice(0, 2).every((line) => line.startsWith("lint -lint "))).toBe(true);
  expect(events[2]).toContain("swift build -c release");
  const domain = `gui/${process.getuid!()}`;
  expect(events.slice(3)).toEqual(
    ["server", "mlx-lm"].flatMap((label) => [
      `${bin}/launchctl print ${domain}/com.matrix-agent.${label}`,
      `${bin}/launchctl bootout ${domain}/com.matrix-agent.${label}`,
      `${bin}/launchctl bootstrap ${domain} ${join(dir, `${prefix + label}.plist`)}`,
    ]),
  );
});

test("invalid second plist leaves installed files and services untouched", async () => {
  const prefix = launchdFixture();
  mkdirSync(join(dir, "Library/LaunchAgents"), { recursive: true });
  writeFileSync(join(dir, `${prefix}server.plist`), "prior");
  stub("plutil", '[[ "$2" != *mlx-lm.plist ]]');
  await expect(invoke("install-launchd")).rejects.toThrow(
    "Failed to validate com.matrix-agent.mlx-lm.plist",
  );
  expect(read(`${prefix}server.plist`)).toBe("prior");
  expect(existsSync(join(dir, "events"))).toBe(false);
});

test("failed Swift build never unloads agents, and bootstrap failures reach the caller", async () => {
  const prefix = launchdFixture();
  stub("swift", "exit 1");
  await expect(invoke("install-launchd")).rejects.toThrow("MLX Swift build failed");
  expect(read("events")).not.toContain("launchctl");
  expect(existsSync(join(dir, `${prefix}server.plist`))).toBe(false);
  stub("swift", "exit 0");
  stub("launchctl", '[[ "$1" != bootstrap ]]');
  await expect(invoke("install-launchd")).rejects.toThrow("Failed to load");
  expect(existsSync(join(dir, `${prefix}mlx-lm.plist`))).toBe(false);
});

test("bun run launchd:install handles XML characters in the home path", () => {
  const prefix = launchdFixture();
  const home = join(dir, "Home & Test");
  mkdirSync(home);
  const cwd = join(dir, "ts-stack");
  cpSync(join(import.meta.dir, "../../package.json"), join(cwd, "package.json"));
  const result = Bun.spawnSync([process.execPath, "run", "launchd:install"], {
    cwd,
    env: { ...env, HOME: home },
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(readFileSync(join(home, `${prefix}server.plist`), "utf8")).toContain(
    "Home &amp; Test/Library/Logs",
  );
});
