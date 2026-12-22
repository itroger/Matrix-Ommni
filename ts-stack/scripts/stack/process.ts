import { dlopen, read as memory } from "bun:ffi";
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
import { constants as os } from "node:os";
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

export function read(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}

export function listeners(port: number, strict = false) {
  const result = run("lsof", "-nP", "-ti", `tcp:${port}`, "-sTCP:LISTEN");
  if (strict && (result.error || (result.status !== 0 && result.status !== 1)))
    throw new Error(`Cannot inspect port ${port}`, { cause: result.error });
  return (result.stdout || "")
    .split(/\s+/)
    .map(Number)
    .filter((pid) => pid > (strict ? 0 : 1));
}

export function signal(pid: number, force = false) {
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

// Keep the inode stable. Closing the descriptor (including on process death)
// releases the kernel lock. Never unlink a file other waiters have opened.
export async function withLock<T>(
  name: string,
  action: () => Promise<T>,
  timeout = 300_000,
): Promise<T> {
  mkdirSync(logs, { recursive: true });
  const mac = process.platform === "darwin";
  const libc = dlopen(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
    flock: { args: ["i32", "i32"], returns: "i32" },
    [mac ? "__error" : "__errno_location"]: { args: [], returns: "ptr" },
  });
  try {
    const fd = openSync(join(logs, `${name}.lock`), "a", 0o600);
    try {
      const deadline = Date.now() + timeout;
      const exclusiveNonblocking = 2 | 4;
      while (libc.symbols.flock(fd, exclusiveNonblocking) !== 0) {
        const errno = memory.i32(libc.symbols[mac ? "__error" : "__errno_location"]!()!);
        if (errno !== os.errno.EAGAIN && errno !== os.errno.EINTR)
          throw new Error(`Cannot acquire ${name} lock (errno ${errno})`);
        if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${name} lock`);
        await Bun.sleep(50);
      }
      return await action();
    } finally {
      closeSync(fd);
    }
  } finally {
    libc.close();
  }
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
