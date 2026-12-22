import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundle, openMac } from "./build.ts";
import { withEphemeralPostgres } from "./ephemeral-postgres.ts";
import { installLaunchd } from "./launchd.ts";
import { stopModel } from "./model-process.ts";
import { optional, ReadinessTimeout, restartModel, startModels } from "./models.ts";
import {
  bootout,
  env,
  failure,
  freePort,
  launch,
  listeners,
  logs,
  names,
  poll,
  port,
  quitMac,
  read,
  request,
  run,
  signal,
  stack,
  stopPid,
  withLock,
} from "./process.ts";

async function postgres() {
  if (!Bun.which("pg_isready")) return;
  const ready = () => run("pg_isready", "-q").status === 0;
  if (!ready()) {
    run("brew", "services", "start", "postgresql@19");
    if (!(await poll(ready, 15, 1000))) console.warn("PostgreSQL is not ready");
  }
}

async function openCode() {
  if (["false", "0"].includes(env.OPENCODE_ENABLED || "") || env.OPENCODE_AUTOSTART !== "true")
    return;
  const p = port(env.OPENCODE_PORT, 4096);
  const status = async () => (await request(p, "/api/info")).status;
  const code = await status();
  const file = join(env.XDG_STATE_HOME || join(env.HOME!, ".local/state"), "opencode/service.json");
  if (
    code === 200 ||
    (code === 401 &&
      (env.OPENCODE_SERVER_PASSWORD || statSync(file, { throwIfNoEntry: false })?.size))
  )
    return;
  if (!Bun.which("opencode")) throw new Error("OpenCode unavailable");
  if (code === 401) await freePort(p);
  launch("opencode-serve", [
    "opencode",
    "serve",
    "--service",
    "--hostname",
    "127.0.0.1",
    "--port",
    String(p),
  ]);
  if (!(await poll(async () => [200, 401].includes(await status()), 30)))
    throw new Error("OpenCode delegation unavailable");
}

const bunRun = (dir: string, ...args: string[]) => [
  "bun",
  "run",
  "--cwd",
  join(stack, dir),
  ...args,
];
async function server(starting = false) {
  const p = port(env.OMNI_PORT, 3000);
  bootout("server");
  stopPid("agent-server");
  if (!(await freePort(p, starting ? 20 : 5)) && starting) {
    console.warn("Port still occupied, leaving existing server on", p);
    return;
  }
  launch("agent-server", bunRun("packages/agent-server", "start"));
  if (!(await poll(async () => (await request(p)).ok, starting ? 30 : 20, starting ? 500 : 300)))
    throw failure("agent-server");
  console.log("agent-server ready on", p);
}

function syncToken() {
  const service = "com.matrix-agent.server",
    account = "local-api-token";
  if (env.OMNI_AUTH_TOKEN) {
    // Keep credentials off the command line and out of process listings.
    const token = env.OMNI_AUTH_TOKEN.replace(/[\r\n]/g, "").replace(/["\\]/g, "\\$&");
    spawnSync("security", ["-i", "-q"], {
      input: `add-generic-password -U -s "${service}" -a "${account}" -w "${token}"\n`,
      stdio: ["pipe", "ignore", "ignore"],
    });
  } else {
    const token = run(
      "security",
      "find-generic-password",
      "-s",
      service,
      "-a",
      account,
      "-w",
    ).stdout?.replace(/\s/g, "");
    if (token) env.OMNI_AUTH_TOKEN = token;
  }
}

async function web() {
  const p = port(env.WEB_PORT, 3001);
  stopPid("web");
  await freePort(p);
  launch("web", bunRun("apps/web", "dev", "--", "--port", String(p), "--host", "127.0.0.1"));
  writeFileSync(join(logs, "web.port"), `${p}\n`);
  if (await poll(async () => (await request(p, "/")).ok, 240)) {
    const pid = listeners(p)[0];
    if (pid) writeFileSync(join(logs, "web.pid"), `${pid}\n`);
  } else console.warn("Web workbench still compiling. See", join(logs, "web.log"));
  const url = `http://localhost:${p}`;
  console.log("Web workbench:", url);
  if ((env.MATRIX_OPEN_WEB || "1") === "1") run(Bun.which("open") || "xdg-open", url);
}

async function up(args: string[]) {
  await postgres();
  await withLock("models", startModels);
  await optional(openCode);
  await server(true);
  syncToken();
  if (env.MATRIX_SKIP_WEB !== "1") await web();
  if (env.MATRIX_SKIP_MACOS !== "1") await optional(openMac);
  if (env.MATRIX_SKIP_CLI !== "1") {
    const child = Bun.spawn(bunRun("apps/cli", "dev", ...args), {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    process.exitCode = await child.exited;
  }
}

async function down() {
  bootout("server");
  bootout("mlx-lm");
  for (const name of names) {
    if (name === "agent-server" || name === "web" || name === "opencode-serve") stopPid(name);
    else await stopModel(name);
  }
  const path = join(logs, "web.port");
  for (const pid of listeners(port(read(path) || env.WEB_PORT, 3001))) signal(pid);
  rmSync(path, { force: true });
  await quitMac();
  console.log("Matrix Agent background services stopped.");
}

async function main([command, ...args]: string[]) {
  if (command === "build-webview") return bundle();
  if (command === "install-launchd") return installLaunchd();
  if (command === "with-ephemeral-postgres") return withEphemeralPostgres(args);
  mkdirSync(logs, { recursive: true });
  if (command === "down") return withLock("models", down);
  if (command === "up") return up(args);
  if (command === "restart") {
    const [service, model, flag] = args;
    if (service === "server") return server();
    if (
      service === "mlx" ||
      service === "vlm" ||
      service === "embeddings" ||
      service === "imagegen"
    )
      return withLock("models", () => restartModel(service, model, flag));
  }
  throw new Error(
    "Usage: up | down | build-webview | install-launchd | with-ephemeral-postgres <cmd> [args...] | restart server|mlx|vlm|embeddings|imagegen [model] [--lazy]",
  );
}

try {
  await main(Bun.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = error instanceof ReadinessTimeout ? 2 : 1;
}
