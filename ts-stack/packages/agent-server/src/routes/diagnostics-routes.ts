import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Hono } from "hono";
import { expandUserPath } from "@matrix-agent/core-infra";

export interface DiagnosticsRoutesDeps {
  /**
   * Directory holding the agent-server log files. Defaults to
   * `~/Library/Logs/matrix-agent` (override with OMNI_LOG_DIR). Injected by
   * tests so they never touch the real user log directory.
   */
  logDir?: string;
}

/**
 * Fixed allowlist of agent-server log sinks. Two startup modes write here:
 * - manual start (infra/scripts/start-all.sh / restart-server.sh) redirects
 *   both stdout and stderr into `agent-server.log`;
 * - launchd (infra/launchd/com.matrix-agent.server.plist) splits them into
 *   `agent-server.stdout.log` / `agent-server.stderr.log`.
 *
 * The stream id maps to a fixed filename — the client can never influence the
 * resolved path, so other files in the log directory (which sysdiagnose can
 * sweep) stay unreachable.
 */
const LOG_STREAMS = [
  { id: "combined", file: "agent-server.log" },
  { id: "stdout", file: "agent-server.stdout.log" },
  { id: "stderr", file: "agent-server.stderr.log" },
] as const;

type LogStreamId = (typeof LOG_STREAMS)[number]["id"];

const DEFAULT_LOG_DIR = "~/Library/Logs/matrix-agent";

/** Tail at most this many lines per request (500 by default). */
const MAX_TAIL_LINES = 5000;
const MIN_TAIL_LINES = 50;

function findLogStream(id: string) {
  return LOG_STREAMS.find((stream) => stream.id === id);
}

function describeLogFile(logDir: string, stream: { id: LogStreamId; file: string }) {
  const filePath = join(logDir, stream.file);
  if (!existsSync(filePath)) return null;
  const stats = statSync(filePath);
  if (!stats.isFile()) return null;
  return {
    id: stream.id,
    file: filePath,
    sizeBytes: stats.size,
    modifiedAt: stats.mtime.toISOString(),
  };
}

/**
 * Registers agent-server diagnostics endpoints for the Web workbench and
 * native clients: the log-file catalog and a bounded tail reader. Both live
 * under the dynamic `basePath` prefix (default `/api/mastra/matrix`, derived
 * from `MASTRA_API_PREFIX`) — still under `/api/*`, so the global
 * Bearer-token guard applies.
 */
export function registerDiagnosticsRoutes(app: Hono, basePath: string, deps: DiagnosticsRoutesDeps = {}): void {
  const logDir = deps.logDir
    ? deps.logDir
    : process.env.OMNI_LOG_DIR?.trim()
      ? expandUserPath(process.env.OMNI_LOG_DIR)
      : expandUserPath(DEFAULT_LOG_DIR);

  app.get(`${basePath}/logs`, (c) => {
    const streams = LOG_STREAMS.map((stream) => describeLogFile(logDir, stream)).filter(
      (entry): entry is NonNullable<typeof entry> => entry !== null,
    );
    return c.json({ dir: logDir, streams });
  });

  app.get(`${basePath}/logs/tail`, async (c) => {
    const stream = findLogStream((c.req.query("stream") ?? "").trim());
    if (!stream) {
      return c.json(
        { error: "Unknown log stream; expected one of combined, stdout, stderr" },
        400,
      );
    }

    const entry = describeLogFile(logDir, stream);
    if (!entry) {
      return c.json({ error: `Log stream "${stream.id}" not found in ${logDir}` }, 404);
    }

    const parsedLines = Number.parseInt(c.req.query("lines") ?? "", 10);
    const lines = Number.isFinite(parsedLines)
      ? Math.min(Math.max(parsedLines, MIN_TAIL_LINES), MAX_TAIL_LINES)
      : 500;

    // Read only the trailing window of the file: lines * an average-line
    // heuristic plus slack, so huge logs never get fully buffered.
    const file = Bun.file(entry.file);
    const readBytes = Math.min(entry.sizeBytes, lines * 512 + 64 * 1024);
    const raw = await file
      .slice(Math.max(0, entry.sizeBytes - readBytes), entry.sizeBytes)
      .text();

    const truncated = readBytes < entry.sizeBytes;
    const allLines = raw.split("\n");
    if (allLines.length > 0 && allLines[allLines.length - 1] === "") allLines.pop();
    // The first line is usually cut mid-way when the window starts mid-file.
    const body = truncated ? allLines.slice(1) : allLines;
    const selected = body.slice(-lines);

    return c.json({
      stream: stream.id,
      file: entry.file,
      sizeBytes: entry.sizeBytes,
      truncated,
      lines: selected.length,
      content: selected.join("\n"),
    });
  });
}
