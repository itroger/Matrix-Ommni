import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listeners, logs, poll, read, root, type Service, signal } from "./process.ts";

type ModelName = Extract<Service, `mlx-${string}`>;
const modes = { "mlx-lm": "text", "mlx-vlm": "vlm", "mlx-embeddings": "embeddings" };
const imageScript = join(root, "infra/mlx-imagegen/server.py");

function snapshot() {
  const result = spawnSync("ps", ["-ww", "-axo", "pid=,lstart=,command="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0 || !result.stdout.trim())
    throw new Error("Cannot inspect model processes with ps", { cause: result.error });
  const rows = new Map<number, { started: string; command: string }>();
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\S+\s+\S+\s+\S+\s+\d+:\d+:\d+\s+\d+)\s+(.+)$/.exec(line);
    if (match) rows.set(Number(match[1]), { started: match[2]!, command: match[3]! });
  }
  if (!rows.size) throw new Error("Unrecognized ps output");
  return rows;
}

// A launcher can exec a different interpreter. Keep the numeric PID file
// compatible and bind it to the process start time and configured port.
export function rememberModel(name: ModelName, pid: number, port: number) {
  const row = snapshot().get(pid);
  if (!row) throw new Error(`${name} exited before its PID could be verified`);
  writeFileSync(join(logs, `${name}.owner`), `${pid} ${port} ${row.started}\n`);
}

export function matchesModel(command: string, name: ModelName, binary: string, port: number) {
  if (name === "mlx-imagegen") return command === `${binary} ${imageScript} --port ${port}`;
  if (!command.startsWith(`${binary} ${modes[name]} `)) return false;
  const ports = [...command.matchAll(/(?:^|\s)--port\s+(\d+)(?=\s|$)/g)];
  return ports.length === 1 && ports[0]?.[1] === String(port);
}

export async function stopModel(name: ModelName, target?: { binary: string; port: number }) {
  const pidPath = join(logs, `${name}.pid`);
  const ownerPath = join(logs, `${name}.owner`);
  const pid = Number(read(pidPath));
  const owner = read(ownerPath);
  if (!target && !pid) return;
  const recordedPort = Number(owner.split(" ")[1]);
  const victims = new Map<number, string>();
  const rows = snapshot();
  for (const [id, { started, command }] of rows) {
    if (id <= 1 || id === process.pid) continue;
    const recorded =
      id === pid &&
      recordedPort > 0 &&
      (!target || target.port === recordedPort) &&
      owner === `${id} ${recordedPort} ${started}`;
    const exact = target && matchesModel(command, name, target.binary, target.port);
    // Older installations have only a PID. Require a recognizable server
    // command before trusting it, even for stop-all (which doesn't load .env).
    const legacy =
      id === pid &&
      !owner &&
      (name === "mlx-imagegen"
        ? /^(?:.*\/)?python(?:[0-9.]+)?$/i.test(command.slice(0, -imageScript.length - 1)) &&
          command.endsWith(` ${imageScript}`) &&
          (!target || listeners(target.port, true).includes(id))
        : !target &&
          command.startsWith(
            join(root, "apple-stack/MLXSwiftServer/.build/release/mlx-swift-server") +
              " " +
              modes[name] +
              " ",
          ));
    if (recorded || exact || legacy) victims.set(id, started);
  }
  const remaining = () => {
    const current = snapshot();
    return [...victims].filter(([id, started]) => current.get(id)?.started === started);
  };
  if (victims.size) {
    for (const [id] of remaining()) signal(id);
    if (!(await poll(() => !remaining().length, 10, 100))) {
      for (const [id] of remaining()) signal(id, true);
      if (!(await poll(() => !remaining().length, 5, 100)))
        throw new Error(`Timed out stopping ${name}`);
    }
  }
  if (target && listeners(target.port, true).length)
    throw new Error(`Port ${target.port} is still in use`);
  rmSync(pidPath, { force: true });
  rmSync(ownerPath, { force: true });
}
