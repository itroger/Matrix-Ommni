import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { env, executable, poll, port, root } from "./process.ts";

const DEFAULT_PG_BIN_CANDIDATES = [
  "/opt/homebrew/opt/postgresql@19/bin",
  "/opt/homebrew/opt/postgresql@18/bin",
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/lib/postgresql/19/bin",
  "/usr/lib/postgresql/18/bin",
] as const;

export function resolvePgBin(
  pgBinDir = env.PG_BIN_DIR,
  pathEnv = env.PATH,
  candidates: readonly string[] = DEFAULT_PG_BIN_CANDIDATES,
): string {
  if (pgBinDir && executable(join(pgBinDir, "initdb"))) {
    return pgBinDir;
  }
  const fromPath = Bun.which("initdb", { PATH: pathEnv ?? "" });
  if (fromPath) {
    return dirname(fromPath);
  }
  for (const candidate of candidates) {
    if (executable(join(candidate, "initdb"))) {
      return candidate;
    }
  }
  throw new Error("PostgreSQL server binaries (initdb/pg_ctl) not found. Set PG_BIN_DIR.");
}

export function allocateEphemeralPort(): number {
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data() {},
    },
  });
  const allocated = listener.port;
  listener.stop(true);
  return allocated;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function printLogIfPresent(logFile: string): void {
  if (!existsSync(logFile)) return;
  const content = readFileSync(logFile, "utf8");
  if (content) process.stderr.write(content);
}

const useProcessGroup = process.platform !== "win32";
const SIGNAL_GRACE_MS = 2000;

function signalProcessGroup(child: Bun.Subprocess, signal: NodeJS.Signals): void {
  if (useProcessGroup && Number.isSafeInteger(child.pid) && child.pid > 1) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  try {
    child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function readPostmasterPid(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const firstLine = readFileSync(pidFile, "utf8").split(/\r?\n/, 1)[0]?.trim();
  if (!firstLine || !/^\d+$/.test(firstLine)) return undefined;
  const pid = Number(firstLine);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!useProcessGroup || !Number.isSafeInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function runPgTool(
  bin: string,
  args: string[],
  pgEnv: NodeJS.ProcessEnv,
  stdio: ["ignore", "ignore" | "inherit", "ignore" | "inherit"],
): number {
  const result = spawnSync(bin, args, { env: pgEnv, stdio });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

export async function withEphemeralPostgres(args: string[]): Promise<void> {
  if (args.length === 0) {
    console.error("Usage: with-ephemeral-postgres <command> [args...]");
    process.exitCode = 2;
    return;
  }

  const pgBin = resolvePgBin();
  const pgPath = env.PATH ? `${pgBin}:${env.PATH}` : pgBin;
  const pgEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: pgPath,
    LC_ALL: env.LC_ALL || "C",
  };

  const pgPort = env.MATRIX_PG_TEST_PORT
    ? port(env.MATRIX_PG_TEST_PORT, 0)
    : allocateEphemeralPort();

  const tmpRoot = mkdtempSync(join(tmpdir(), "matrix-pg-ephemeral."));
  const dataDir = join(tmpRoot, "data");
  const socketDir = join(tmpRoot, "socket");
  const logFile = join(tmpRoot, "postgres.log");
  mkdirSync(socketDir, { recursive: true });

  let cleanedUp = false;
  let activeChild: Bun.Subprocess | undefined;
  let receivedSignal: NodeJS.Signals | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let signalDeadline = 0;

  const cleanup = (): boolean => {
    if (cleanedUp) return true;
    cleanedUp = true;

    const pidFile = join(dataDir, "postmaster.pid");
    if (existsSync(pidFile)) {
      const pidBeforeStop = readPostmasterPid(pidFile);
      const stopResult = spawnSync(
        join(pgBin, "pg_ctl"),
        ["-D", dataDir, "-m", "immediate", "stop"],
        {
          env: pgEnv,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        },
      );

      const stopFailed = Boolean(stopResult.error) || stopResult.status !== 0;
      const pidAfterStop = readPostmasterPid(pidFile);
      const stillRunning = pidAfterStop !== undefined && isPidAlive(pidAfterStop);

      if (stopFailed || stillRunning) {
        const details = [
          stopResult.error
            ? `error=${stopResult.error.message}`
            : `exit=${stopResult.status ?? "unknown"}`,
          pidAfterStop !== undefined
            ? `pid=${pidAfterStop}`
            : pidBeforeStop !== undefined
              ? `pid=${pidBeforeStop}`
              : undefined,
          stillRunning ? "postmaster process is still alive" : undefined,
        ]
          .filter(Boolean)
          .join(", ");
        console.error(
          `Failed to stop ephemeral PostgreSQL (${details}); preserving temporary directory: ${tmpRoot}`,
        );
        const output = [stopResult.stderr, stopResult.stdout]
          .map((chunk) => chunk?.trim())
          .filter(Boolean)
          .join("\n");
        if (output) console.error(output);
        if (existsSync(logFile)) console.error(`PostgreSQL log: ${logFile}`);
        return false;
      }
    }

    rmSync(tmpRoot, { recursive: true, force: true });
    return true;
  };

  const onSignal = (signal: NodeJS.Signals) => {
    const alreadySignaled = receivedSignal !== undefined;
    receivedSignal = signal;
    if (activeChild) {
      const target = activeChild;
      if (alreadySignaled) {
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = undefined;
        }
        signalProcessGroup(target, "SIGKILL");
        return;
      }
      signalProcessGroup(target, signal);
      signalDeadline = Date.now() + SIGNAL_GRACE_MS;
      killTimer = setTimeout(() => {
        killTimer = undefined;
        signalProcessGroup(target, "SIGKILL");
      }, SIGNAL_GRACE_MS);
      return;
    }
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    const initStatus = runPgTool(
      join(pgBin, "initdb"),
      ["-D", dataDir, "--auth=trust", "--username=postgres", "--no-locale", "--encoding=UTF8"],
      pgEnv,
      ["ignore", "ignore", "inherit"],
    );
    if (initStatus !== 0) {
      throw new Error(`initdb failed with exit code ${initStatus}`);
    }

    const pgOptions = [
      `-p ${pgPort}`,
      `-k ${shellQuote(socketDir)}`,
      "-h 127.0.0.1",
      "-c fsync=off",
      "-c synchronous_commit=off",
      "-c full_page_writes=off",
    ].join(" ");

    const startStatus = runPgTool(
      join(pgBin, "pg_ctl"),
      ["-D", dataDir, "-l", logFile, "-o", pgOptions, "start"],
      pgEnv,
      ["ignore", "ignore", "inherit"],
    );
    if (startStatus !== 0) {
      printLogIfPresent(logFile);
      throw new Error(`pg_ctl start failed with exit code ${startStatus}`);
    }

    const isReady = () =>
      runPgTool(
        join(pgBin, "pg_isready"),
        ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "-q"],
        pgEnv,
        ["ignore", "ignore", "ignore"],
      ) === 0;

    if (!(await poll(isReady, 50, 200))) {
      printLogIfPresent(logFile);
      throw new Error(`Ephemeral PostgreSQL did not become ready on port ${pgPort}`);
    }

    const createDbStatus = runPgTool(
      join(pgBin, "createdb"),
      ["-h", "127.0.0.1", "-p", String(pgPort), "-U", "postgres", "matrix_ci"],
      pgEnv,
      ["ignore", "inherit", "inherit"],
    );
    if (createDbStatus !== 0) {
      throw new Error(`createdb failed with exit code ${createDbStatus}`);
    }

    const initSqlPath = join(root, "infra/postgres/001_init.sql");
    const psqlStatus = runPgTool(
      join(pgBin, "psql"),
      [
        "-h",
        "127.0.0.1",
        "-p",
        String(pgPort),
        "-U",
        "postgres",
        "-d",
        "matrix_ci",
        "-v",
        "ON_ERROR_STOP=1",
        "-f",
        initSqlPath,
      ],
      pgEnv,
      ["ignore", "ignore", "inherit"],
    );
    if (psqlStatus !== 0) {
      throw new Error(`psql extension bootstrap failed with exit code ${psqlStatus}`);
    }

    const childEnv: Record<string, string | undefined> = {
      ...env,
      PATH: pgPath,
      OMNI_PG_INTEGRATION_URL: `postgres://postgres@127.0.0.1:${pgPort}/matrix_ci`,
      MATRIX_PG_ISOLATED_INSTANCE: "1",
      MATRIX_PG_TEST_INSTANCE_DIR: dataDir,
      MATRIX_PG_TEST_ADMIN_URL: `postgres://postgres@127.0.0.1:${pgPort}/postgres`,
    };

    const child = Bun.spawn(args, {
      env: childEnv,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      detached: useProcessGroup,
    });
    activeChild = child;
    const exitCode = await child.exited;
    if (receivedSignal && useProcessGroup) {
      const remainingMs = Math.max(0, signalDeadline - Date.now());
      const attempts = Math.ceil(remainingMs / 50);
      const drained =
        !isProcessGroupAlive(child.pid) ||
        (attempts > 0 && (await poll(() => !isProcessGroupAlive(child.pid), attempts, 50)));
      if (!drained) {
        signalProcessGroup(child, "SIGKILL");
        await poll(() => !isProcessGroupAlive(child.pid), 20, 50);
      }
    }
    activeChild = undefined;
    process.exitCode = receivedSignal ? (receivedSignal === "SIGINT" ? 130 : 143) : exitCode;
  } finally {
    activeChild = undefined;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = undefined;
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    const cleaned = cleanup();
    if (!cleaned && (process.exitCode === undefined || process.exitCode === 0)) {
      process.exitCode = 1;
    }
  }
}
