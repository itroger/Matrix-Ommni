import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const root = resolve(import.meta.dir, "../../..");
export const env = process.env;
export const logs = env.LOG_DIR || join(env.HOME!, "Library/Logs/matrix-agent");
export const scripts = join(root, "infra/scripts");
export const stack = join(root, "ts-stack");
export const names = [
  "agent-server",
  "web",
  "opencode-serve",
  "mlx-embeddings",
  "mlx-imagegen",
  "mlx-lm",
  "mlx-vlm",
] as const;
export type Service = (typeof names)[number];

export function executable(path?: string): path is string {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function run(command: string, ...args: string[]) {
  return spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

export async function poll(check: () => boolean | Promise<boolean>, attempts: number, delay = 500) {
  for (let i = 0; i < attempts; i++) {
    if (await check()) return true;
    await Bun.sleep(delay);
  }
  return false;
}

export function port(value: string | undefined, fallback: number) {
  if (!value) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535)
    throw new Error(`Invalid TCP port: ${value}`);
  return Number(value);
}

function read(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

export function listeners(port: number) {
  return (run("lsof", "-ti", `tcp:${port}`, "-sTCP:LISTEN").stdout || "")
    .split(/\s+/)
    .map(Number)
    .filter((pid) => pid > 1);
}

function signal(pid: number, force = false) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, force ? "SIGKILL" : "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function stopPid(name: Service) {
  const path = join(logs, `${name}.pid`);
  signal(Number(read(path)));
  rmSync(path, { force: true });
}

export async function freePort(port: number, attempts = 20, force = false) {
  const empty = () => listeners(port).length === 0;
  for (const pid of listeners(port)) signal(pid);
  if (await poll(empty, attempts)) return true;
  if (!force) return false;
  console.warn("Escalating to SIGKILL on port", port);
  for (const pid of listeners(port)) signal(pid, true);
  return poll(empty, 5);
}

export function launchdDomain() {
  return `gui/${process.getuid!()}`;
}

export function bootout(label: "server" | "mlx-lm") {
  const service = `${launchdDomain()}/com.matrix-agent.${label}`;
  if (run("launchctl", "print", service).status === 0) run("launchctl", "bootout", service);
}

export function launch(name: Service, cmd: string[]) {
  mkdirSync(logs, { recursive: true });
  const fd = openSync(join(logs, `${name}.log`), name.startsWith("mlx-") ? "a" : "w");
  try {
    const child = Bun.spawn(cmd, { stdin: "ignore", stdout: fd, stderr: fd, detached: true });
    child.unref();
    writeFileSync(join(logs, `${name}.pid`), `${child.pid}\n`);
    return child;
  } finally {
    closeSync(fd);
  }
}

export function failure(name: string) {
  const path = join(logs, `${name}.log`);
  return new Error(`${name} failed. See ${path}\n${run("tail", "-n", "20", path).stdout || ""}`);
}

export async function request(port: number, path = "/health", model?: string, timeout = 2000) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(timeout),
      redirect: "manual",
      ...(model !== undefined && {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: model || undefined,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: 1,
        }),
      }),
    });
    return { status: response.status, ok: response.status < 400, body: await response.text() };
  } catch {
    return { status: 0, ok: false, body: "" };
  }
}

export async function quitMac(wait = false) {
  const running = () => run("pgrep", "-x", "MatrixAgentMac").status === 0;
  if (!running()) return;
  if (run("osascript", "-e", 'tell application "Matrix Agent" to quit').status !== 0)
    run("pkill", "-x", "MatrixAgentMac");
  if (wait) await poll(() => !running(), 20);
}

export async function down() {
  bootout("server");
  bootout("mlx-lm");
  for (const name of names) stopPid(name);
  const path = join(logs, "web.port");
  for (const pid of listeners(port(read(path) || env.WEB_PORT, 3001))) signal(pid);
  rmSync(path, { force: true });
  await quitMac();
  console.log("Matrix Agent background services stopped.");
}
