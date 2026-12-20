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
import { allocateEphemeralPort, resolvePgBin } from "./ephemeral-postgres.ts";
import { root, scripts } from "./process.ts";

let dir: string;
let pgBin: string;
let shimBin: string;
let customTmp: string;

function stub(binDir: string, name: string, body: string) {
  writeFileSync(join(binDir, name), `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "matrix pg "));
  pgBin = join(dir, "pg-bin");
  shimBin = join(dir, "bin");
  customTmp = join(dir, "tmp space");
  mkdirSync(pgBin, { recursive: true });
  mkdirSync(shimBin, { recursive: true });
  mkdirSync(customTmp, { recursive: true });

  cpSync(scripts, join(dir, "infra/scripts"), { recursive: true });
  cpSync(join(root, "infra/postgres"), join(dir, "infra/postgres"), { recursive: true });
  cpSync(import.meta.dir, join(dir, "ts-stack/scripts/stack"), { recursive: true });

  stub(shimBin, "bun", `exec "${process.execPath}" "$@"`);

  stub(
    pgBin,
    "initdb",
    `echo "initdb $*" >> "$TEST_LOG"
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-D" ]]; then mkdir -p "$2"; shift 2; else shift; fi
done`,
  );
  stub(
    pgBin,
    "pg_ctl",
    `echo "pg_ctl $*" >> "$TEST_LOG"
DATA_DIR=""
LOG_FILE=""
ACTION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) DATA_DIR="$2"; shift 2 ;;
    -l) LOG_FILE="$2"; shift 2 ;;
    -o|-m) shift 2 ;;
    start|stop) ACTION="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "$ACTION" == "start" ]]; then
  echo "12345" > "$DATA_DIR/postmaster.pid"
  if [[ -n "$LOG_FILE" ]]; then echo "fake postgres log" > "$LOG_FILE"; fi
elif [[ "$ACTION" == "stop" ]]; then
  rm -f "$DATA_DIR/postmaster.pid"
fi`,
  );
  stub(pgBin, "pg_isready", `echo "pg_isready $*" >> "$TEST_LOG"\nexit 0`);
  stub(pgBin, "createdb", `echo "createdb $*" >> "$TEST_LOG"\nexit 0`);
  stub(pgBin, "psql", `echo "psql $*" >> "$TEST_LOG"\nexit 0`);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function runWrapper(args: string[], extraEnv: Record<string, string> = {}) {
  const child = Bun.spawn(
    ["/bin/bash", join(dir, "infra/scripts/with-ephemeral-postgres.sh"), ...args],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${shimBin}:/usr/bin:/bin`,
        TMPDIR: customTmp,
        PG_BIN_DIR: pgBin,
        TEST_LOG: join(dir, "pg.log"),
        ...extraEnv,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

test("resolvePgBin honors PG_BIN_DIR, PATH, fallback candidates, and errors when missing", () => {
  const pathDir = join(dir, "path-pg");
  const fallbackDir = join(dir, "fallback-pg");
  mkdirSync(pathDir, { recursive: true });
  mkdirSync(fallbackDir, { recursive: true });
  stub(pathDir, "initdb", "exit 0");
  stub(fallbackDir, "initdb", "exit 0");

  expect(resolvePgBin(pgBin, pathDir, [fallbackDir])).toBe(pgBin);
  expect(resolvePgBin("", pathDir, [fallbackDir])).toBe(pathDir);
  expect(resolvePgBin(join(dir, "missing"), "", [fallbackDir])).toBe(fallbackDir);
  expect(() => resolvePgBin(join(dir, "missing"), "", [join(dir, "nope")])).toThrow(
    "PostgreSQL server binaries (initdb/pg_ctl) not found. Set PG_BIN_DIR.",
  );
});

test("allocateEphemeralPort returns a usable TCP port", () => {
  const allocated = allocateEphemeralPort();
  expect(Number.isInteger(allocated)).toBe(true);
  expect(allocated).toBeGreaterThan(0);
  expect(allocated).toBeLessThanOrEqual(65535);
});

test("wrapper exits with code 2 when no command is provided", async () => {
  const result = await runWrapper([]);
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("Usage:");
});

test("bootstraps cluster, exports isolated env, propagates child exit code, and cleans up", async () => {
  const envOut = join(dir, "child-env.json");
  const result = await runWrapper([
    process.execPath,
    "-e",
    `
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(envOut)}, JSON.stringify({
  url: process.env.OMNI_PG_INTEGRATION_URL,
  isolated: process.env.MATRIX_PG_ISOLATED_INSTANCE,
  dataDir: process.env.MATRIX_PG_TEST_INSTANCE_DIR,
  adminUrl: process.env.MATRIX_PG_TEST_ADMIN_URL,
  pathHead: (process.env.PATH || "").split(":")[0],
  dataDirExists: fs.existsSync(process.env.MATRIX_PG_TEST_INSTANCE_DIR || ""),
}));
console.log("child-ok");
`,
  ]);

  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("child-ok");

  const captured = JSON.parse(readFileSync(envOut, "utf8")) as {
    url: string;
    isolated: string;
    dataDir: string;
    adminUrl: string;
    pathHead: string;
    dataDirExists: boolean;
  };
  expect(captured.isolated).toBe("1");
  expect(captured.pathHead).toBe(pgBin);
  expect(captured.dataDirExists).toBe(true);
  expect(captured.url).toMatch(/^postgres:\/\/postgres@127\.0\.0\.1:\d+\/matrix_ci$/);
  expect(captured.adminUrl).toBe(captured.url.replace("/matrix_ci", "/postgres"));

  // Ephemeral data directory and temp root are cleaned up on exit.
  expect(existsSync(captured.dataDir)).toBe(false);

  const log = readFileSync(join(dir, "pg.log"), "utf8");
  expect(log).toContain("initdb -D ");
  expect(log).toContain("--auth=trust --username=postgres --no-locale --encoding=UTF8");
  expect(log).toContain("pg_ctl -D ");
  expect(log).toContain("start");
  expect(log).toContain("pg_isready -h 127.0.0.1 -p ");
  expect(log).toContain("createdb -h 127.0.0.1 -p ");
  expect(log).toContain("matrix_ci");
  expect(log).toContain(join(dir, "infra/postgres/001_init.sql"));
  expect(log).toContain("-m immediate stop");
});

test("respects MATRIX_PG_TEST_PORT, rejects invalid ports, and propagates non-zero child exit", async () => {
  const badPort = await runWrapper(["true"], { MATRIX_PG_TEST_PORT: "99999" });
  expect(badPort.exitCode).toBe(1);
  expect(badPort.stderr).toContain("Invalid TCP port: 99999");

  const fail = await runWrapper(["/bin/bash", "-c", 'echo "$OMNI_PG_INTEGRATION_URL"; exit 7'], {
    MATRIX_PG_TEST_PORT: "55432",
  });
  expect(fail.exitCode).toBe(7);
  expect(fail.stdout.trim()).toBe("postgres://postgres@127.0.0.1:55432/matrix_ci");
  expect(readFileSync(join(dir, "pg.log"), "utf8")).toContain("-m immediate stop");
});

test("dumps postgres log and cleans up when pg_ctl start fails", async () => {
  stub(
    pgBin,
    "pg_ctl",
    `DATA_DIR=""
LOG_FILE=""
ACTION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) DATA_DIR="$2"; shift 2 ;;
    -l) LOG_FILE="$2"; shift 2 ;;
    -o|-m) shift 2 ;;
    start|stop) ACTION="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "$ACTION" == "start" ]]; then
  echo "fatal: simulated start failure" > "$LOG_FILE"
  exit 1
fi`,
  );
  const result = await runWrapper(["true"]);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("fatal: simulated start failure");
});

test("forwards SIGTERM to child and stops ephemeral postgres cleanly", async () => {
  const readyFile = join(dir, "child-ready");
  const child = Bun.spawn(
    [
      "/bin/bash",
      join(dir, "infra/scripts/with-ephemeral-postgres.sh"),
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "ok"); setTimeout(() => {}, 30000);`,
    ],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${shimBin}:/usr/bin:/bin`,
        TMPDIR: customTmp,
        PG_BIN_DIR: pgBin,
        TEST_LOG: join(dir, "pg.log"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  for (let i = 0; i < 100 && !existsSync(readyFile); i++) {
    await Bun.sleep(50);
  }
  expect(existsSync(readyFile)).toBe(true);

  child.kill("SIGTERM");
  const code = await child.exited;
  expect(code).toBe(143);
  expect(readFileSync(join(dir, "pg.log"), "utf8")).toContain("-m immediate stop");
}, 10000);

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

test("SIGTERM terminates grandchildren in nested bash -ec chains before exiting", async () => {
  const grandchildPidFile = join(dir, "grandchild.pid");
  const grandchildScript = join(dir, "grandchild.ts");
  writeFileSync(
    grandchildScript,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
setTimeout(() => {}, 30000);
`,
  );

  // Mirror test:pg's multi-level process tree: wrapper -> bash -ec -> grandchild bun process.
  const child = Bun.spawn(
    [
      "/bin/bash",
      join(dir, "infra/scripts/with-ephemeral-postgres.sh"),
      "/bin/bash",
      "-ec",
      `"${process.execPath}" "${grandchildScript}" && true`,
    ],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${shimBin}:/usr/bin:/bin`,
        TMPDIR: customTmp,
        PG_BIN_DIR: pgBin,
        TEST_LOG: join(dir, "pg.log"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  let grandchildPid = 0;
  try {
    for (let i = 0; i < 100 && !existsSync(grandchildPidFile); i++) {
      await Bun.sleep(50);
    }
    expect(existsSync(grandchildPidFile)).toBe(true);
    grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(grandchildPid).toBeGreaterThan(1);
    expect(isPidAlive(grandchildPid)).toBe(true);

    child.kill("SIGTERM");
    const code = await child.exited;
    expect(code).toBe(143);
    expect(isPidAlive(grandchildPid)).toBe(false);
    expect(readFileSync(join(dir, "pg.log"), "utf8")).toContain("-m immediate stop");
  } finally {
    if (grandchildPid > 1 && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  }
}, 10000);

test("escalates to SIGKILL after grace period when direct child ignores SIGTERM", async () => {
  const readyFile = join(dir, "stubborn-ready");
  const stubbornScript = join(dir, "stubborn.ts");
  writeFileSync(
    stubbornScript,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(readyFile)}, JSON.stringify({
  pid: process.pid,
  dataDir: process.env.MATRIX_PG_TEST_INSTANCE_DIR,
}));
setTimeout(() => {}, 15000);
`,
  );

  const wrapper = Bun.spawn(
    [
      "/bin/bash",
      join(dir, "infra/scripts/with-ephemeral-postgres.sh"),
      process.execPath,
      stubbornScript,
    ],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${shimBin}:/usr/bin:/bin`,
        TMPDIR: customTmp,
        PG_BIN_DIR: pgBin,
        TEST_LOG: join(dir, "pg.log"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  let childPid = 0;
  try {
    for (let i = 0; i < 100 && !existsSync(readyFile); i++) {
      await Bun.sleep(50);
    }
    expect(existsSync(readyFile)).toBe(true);
    const info = JSON.parse(readFileSync(readyFile, "utf8")) as {
      pid: number;
      dataDir: string;
    };
    childPid = info.pid;
    expect(isPidAlive(childPid)).toBe(true);

    const startedAt = Date.now();
    wrapper.kill("SIGTERM");
    const code = await wrapper.exited;
    const elapsedMs = Date.now() - startedAt;

    expect(code).toBe(143);
    expect(elapsedMs).toBeLessThan(5000);
    expect(isPidAlive(childPid)).toBe(false);
    expect(existsSync(info.dataDir)).toBe(false);
    expect(readFileSync(join(dir, "pg.log"), "utf8")).toContain("-m immediate stop");
  } finally {
    if (childPid > 1 && isPidAlive(childPid)) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  }
}, 10000);

test("second termination signal escalates to SIGKILL immediately while grandchild is draining", async () => {
  const grandchildPidFile = join(dir, "stubborn-grandchild.pid");
  const grandchildScript = join(dir, "stubborn-grandchild.ts");
  writeFileSync(
    grandchildScript,
    `import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));
setTimeout(() => {}, 15000);
`,
  );

  const wrapper = Bun.spawn(
    [
      "/bin/bash",
      join(dir, "infra/scripts/with-ephemeral-postgres.sh"),
      "/bin/bash",
      "-ec",
      `"${process.execPath}" "${grandchildScript}" && true`,
    ],
    {
      cwd: dir,
      env: {
        HOME: dir,
        PATH: `${shimBin}:/usr/bin:/bin`,
        TMPDIR: customTmp,
        PG_BIN_DIR: pgBin,
        TEST_LOG: join(dir, "pg.log"),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );

  let grandchildPid = 0;
  try {
    for (let i = 0; i < 100 && !existsSync(grandchildPidFile); i++) {
      await Bun.sleep(50);
    }
    expect(existsSync(grandchildPidFile)).toBe(true);
    grandchildPid = Number(readFileSync(grandchildPidFile, "utf8").trim());
    expect(isPidAlive(grandchildPid)).toBe(true);

    const startedAt = Date.now();
    // First SIGTERM exits bash immediately while grandchild ignores SIGTERM and stays alive.
    wrapper.kill("SIGTERM");
    await Bun.sleep(150);
    expect(isPidAlive(grandchildPid)).toBe(true);
    // Second SIGTERM immediately escalates to SIGKILL without premature cleanup.
    wrapper.kill("SIGTERM");
    const code = await wrapper.exited;
    const elapsedMs = Date.now() - startedAt;

    expect(code).toBe(143);
    expect(elapsedMs).toBeLessThan(1500);
    expect(isPidAlive(grandchildPid)).toBe(false);
    expect(readFileSync(join(dir, "pg.log"), "utf8")).toContain("-m immediate stop");
  } finally {
    if (grandchildPid > 1 && isPidAlive(grandchildPid)) {
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        // Ignore if already exited.
      }
    }
  }
}, 10000);

test("preserves temporary directory and logs diagnostics when pg_ctl stop fails", async () => {
  const dataDirFile = join(dir, "captured-data-dir");
  stub(
    pgBin,
    "pg_ctl",
    `DATA_DIR=""
LOG_FILE=""
ACTION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) DATA_DIR="$2"; shift 2 ;;
    -l) LOG_FILE="$2"; shift 2 ;;
    -o|-m) shift 2 ;;
    start|stop) ACTION="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "$ACTION" == "start" ]]; then
  echo "999999" > "$DATA_DIR/postmaster.pid"
  echo "fake postgres log" > "$LOG_FILE"
elif [[ "$ACTION" == "stop" ]]; then
  echo "pg_ctl: server does not shut down" >&2
  exit 1
fi`,
  );

  const result = await runWrapper([
    "/bin/bash",
    "-ec",
    `printf '%s' "$MATRIX_PG_TEST_INSTANCE_DIR" > ${JSON.stringify(dataDirFile)}`,
  ]);

  const preservedDataDir = readFileSync(dataDirFile, "utf8");
  expect(result.exitCode).toBe(1);
  expect(existsSync(preservedDataDir)).toBe(true);
  expect(existsSync(join(preservedDataDir, "postmaster.pid"))).toBe(true);
  expect(result.stderr).toContain("Failed to stop ephemeral PostgreSQL");
  expect(result.stderr).toContain("pg_ctl: server does not shut down");
  expect(result.stderr).toContain("preserving temporary directory:");
});

test("preserves temporary directory if postmaster PID is still alive after pg_ctl stop", async () => {
  const dataDirFile = join(dir, "captured-live-data-dir");
  const sleeper = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 30000);"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  try {
    stub(
      pgBin,
      "pg_ctl",
      `DATA_DIR=""
LOG_FILE=""
ACTION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -D) DATA_DIR="$2"; shift 2 ;;
    -l) LOG_FILE="$2"; shift 2 ;;
    -o|-m) shift 2 ;;
    start|stop) ACTION="$1"; shift ;;
    *) shift ;;
  esac
done
if [[ "$ACTION" == "start" ]]; then
  echo "${sleeper.pid}" > "$DATA_DIR/postmaster.pid"
  echo "fake postgres log" > "$LOG_FILE"
elif [[ "$ACTION" == "stop" ]]; then
  exit 0
fi`,
    );

    const result = await runWrapper([
      "/bin/bash",
      "-ec",
      `printf '%s' "$MATRIX_PG_TEST_INSTANCE_DIR" > ${JSON.stringify(dataDirFile)}`,
    ]);

    const preservedDataDir = readFileSync(dataDirFile, "utf8");
    expect(result.exitCode).toBe(1);
    expect(existsSync(preservedDataDir)).toBe(true);
    expect(result.stderr).toContain("postmaster process is still alive");
    expect(result.stderr).toContain(`pid=${sleeper.pid}`);
  } finally {
    sleeper.kill("SIGKILL");
    await sleeper.exited;
  }
});
