import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesModel } from "./model-process.ts";
import { poll, root } from "./process.ts";

test("model matching requires executable, role and a complete unique port", () => {
  const bin = "/tmp/path with spaces/model";
  const matches = (cmd: string) => matchesModel(cmd, "mlx-vlm", bin, 808);
  const valid = `${bin} vlm --model test --port 808`;
  expect(matches(valid)).toBe(true);
  for (const cmd of [
    `${valid}1`,
    `bash -c ${valid}`,
    valid.replace("vlm", "text"),
    `${valid} --port 3000`,
    `${bin}-other vlm --port 808`,
  ])
    expect(matches(cmd)).toBe(false);
  const image = `/bin/python3 ${join(root, "infra/mlx-imagegen/server.py")} --port 808`;
  expect(matchesModel(image, "mlx-imagegen", "/bin/python3", 808)).toBe(true);
  expect(matchesModel(image, "mlx-imagegen", "/bin/python3", 8081)).toBe(false);
});

function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "matrix-lock-"));
  const spawn = (code: string) =>
    Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        'import {withLock} from "./process.ts"; import {stopModel} from "./model-process.ts"; import {appendFileSync} from "node:fs";' +
          code,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, LOG_DIR: dir, PATH: `${dir}:${process.env.PATH}` },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
  return {
    dir,
    spawn,
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("concurrent model actions serialize even over a stale lock file", async () => {
  using ws = workspace();
  writeFileSync(join(ws.dir, "models.lock"), "9999999");
  const children = [1, 2, 3, 4].map((i) =>
    ws.spawn(`await withLock("models",async()=>{
    const log=()=>appendFileSync(process.env.LOG_DIR+"/trace","${i}");
    log(); await Bun.sleep(80); log();
  })`),
  );
  expect(await Promise.all(children.map((c) => c.exited))).toEqual([0, 0, 0, 0]);
  expect(readFileSync(join(ws.dir, "trace"), "utf8")).toMatch(/^(?:(\d)\1){4}$/);
});

test("model lock times out while held and is released after SIGKILL", async () => {
  using ws = workspace();
  const child = ws.spawn(
    'await withLock("models",async()=>{appendFileSync(process.env.LOG_DIR+"/ready","1");await Bun.sleep(10000)})',
  );
  try {
    expect(await poll(() => existsSync(join(ws.dir, "ready")), 40, 50)).toBe(true);
    const waiter = ws.spawn('await withLock("models",async()=>{},80)');
    expect(await waiter.exited).not.toBe(0);
    expect(await new Response(waiter.stderr).text()).toContain("Timed out waiting");
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expect(await ws.spawn('await withLock("models",async()=>{},100)').exited).toBe(0);
});

test("model restart fails closed on ps failure or unrelated listener", async () => {
  using ws = workspace();
  const stub = (name: string, body: string) =>
    writeFileSync(join(ws.dir, name), `#!/bin/sh\n${body}`, { mode: 0o755 });
  const check = async (message: string) => {
    const child = ws.spawn('await stopModel("mlx-vlm",{binary:"/tmp/model",port:808})');
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain(message);
  };
  stub("ps", "exit 1");
  await check("Cannot inspect model processes");
  stub("ps", "echo '1 Tue Dec 22 10:00:00 2026 unrelated'");
  stub("lsof", "echo 1");
  await check("still in use");
});

test("stuck model aborts restart after escalation", async () => {
  using ws = workspace();
  // Only advertise a child owned by this test. Simulate a stale process list even after exit.
  const dummy = Bun.spawn(["/bin/sleep", "30"]);
  try {
    writeFileSync(
      join(ws.dir, "ps"),
      `#!/bin/sh
echo '${dummy.pid} Tue Dec 22 10:00:00 2026 /tmp/model vlm --port 808'
`,
      { mode: 0o755 },
    );
    const child = ws.spawn('await stopModel("mlx-vlm",{binary:"/tmp/model",port:808})');
    expect(await child.exited).not.toBe(0);
    expect(await new Response(child.stderr).text()).toContain("Timed out stopping");
    expect(dummy.exitCode !== null || dummy.signalCode !== null).toBe(true);
  } finally {
    if (dummy.signalCode === null) dummy.kill();
    await dummy.exited;
  }
}, 15000);

test("stop ignores a reused PID but terminates the verified loading child", async () => {
  using ws = workspace();
  const dummy = Bun.spawn(["/bin/sleep", "30"]);
  try {
    const pid = dummy.pid;
    writeFileSync(
      join(ws.dir, "ps"),
      `#!/bin/sh
echo '1 Tue Dec 22 10:00:00 2026 init'
if kill -0 ${pid} 2>/dev/null; then echo '${pid} Tue Dec 22 10:00:00 2026 wrapper'; fi
`,
      { mode: 0o755 },
    );
    for (const second of ["01", "00"]) {
      writeFileSync(join(ws.dir, "mlx-vlm.pid"), String(pid));
      writeFileSync(join(ws.dir, "mlx-vlm.owner"), `${pid} 808 Tue Dec 22 10:00:${second} 2026`);
      expect(await ws.spawn('await stopModel("mlx-vlm")').exited).toBe(0);
      if (second === "01") expect(dummy.signalCode).toBeNull();
    }
    expect(dummy.signalCode).toBe("SIGTERM");
  } finally {
    if (dummy.signalCode === null) dummy.kill();
    await dummy.exited;
  }
}, 10000);
