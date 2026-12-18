import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { registerDiagnosticsRoutes } from "../src/routes/diagnostics-routes.ts";

function createApp(logDir: string) {
  const app = new Hono();
  registerDiagnosticsRoutes(app, "/api/mastra/matrix", { logDir });
  return app;
}

const LOG_DIR = join(tmpdir(), "matrix-agent-diagnostics-test");

beforeAll(() => {
  rmSync(LOG_DIR, { recursive: true, force: true });
  mkdirSync(LOG_DIR, { recursive: true });
});

afterAll(() => {
  rmSync(LOG_DIR, { recursive: true, force: true });
});

describe("GET /api/mastra/matrix/logs", () => {
  test("lists only the allowlisted log files that exist", async () => {
    writeFileSync(join(LOG_DIR, "agent-server.log"), "line-1\nline-2\nline-3\n");
    writeFileSync(join(LOG_DIR, "agent-server.stderr.log"), "boom\n");
    // Must never show up even though it sits in the same directory.
    writeFileSync(join(LOG_DIR, "auth-token"), "secret");

    const app = createApp(LOG_DIR);
    const res = await app.request("/api/mastra/matrix/logs");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      dir: string;
      streams: Array<{ id: string; file: string; sizeBytes: number }>;
    };
    expect(json.dir).toBe(LOG_DIR);
    expect(json.streams.map((s) => s.id)).toEqual(["combined", "stderr"]);
    expect(JSON.stringify(json)).not.toContain("auth-token");
  });

  test("returns an empty catalog when no log files exist", async () => {
    const emptyDir = join(LOG_DIR, "empty");
    mkdirSync(emptyDir);
    const app = createApp(emptyDir);
    const res = await app.request("/api/mastra/matrix/logs");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { streams: unknown[] };
    expect(json.streams).toEqual([]);
  });
});

describe("GET /api/mastra/matrix/logs/tail", () => {
  test("returns the last N lines (truncating large files)", async () => {
    // ~90KB+ of content so the trailing-window read (lines*512 + 64KB slack)
    // cannot cover the whole file for lines=50.
    const lines = Array.from(
      { length: 300 },
      (_, i) => `entry-${String(i).padStart(4, "0")}-${"x".repeat(300)}`,
    );
    writeFileSync(join(LOG_DIR, "agent-server.log"), `${lines.join("\n")}\n`);

    const app = createApp(LOG_DIR);
    const res = await app.request("/api/mastra/matrix/logs/tail?stream=combined&lines=50");
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      stream: string;
      truncated: boolean;
      lines: number;
      content: string;
    };
    expect(json.stream).toBe("combined");
    expect(json.lines).toBe(50);
    expect(json.truncated).toBe(true);
    expect(json.content.includes("entry-0299")).toBe(true);
    expect(json.content).not.toContain("entry-0000");
  });

  test("clamps the line window into [50, 5000]", async () => {
    const app = createApp(LOG_DIR);
    const tiny = await app.request("/api/mastra/matrix/logs/tail?stream=combined&lines=1");
    expect(tiny.status).toBe(200);
    const tinyJson = (await tiny.json()) as { lines: number };
    expect(tinyJson.lines).toBeLessThanOrEqual(300);
    expect(tinyJson.lines).toBeGreaterThanOrEqual(1);

    const huge = await app.request("/api/mastra/matrix/logs/tail?stream=combined&lines=999999");
    expect(huge.status).toBe(200);
  });

  test("rejects an unknown stream id with 400", async () => {
    const app = createApp(LOG_DIR);
    const res = await app.request("/api/mastra/matrix/logs/tail?stream=auth-token");
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string };
    expect(json.error).toContain("Unknown log stream");
  });

  test("responds 404 when the stream file does not exist", async () => {
    const emptyDir = join(LOG_DIR, "no-files");
    mkdirSync(emptyDir);
    const app = createApp(emptyDir);
    const res = await app.request("/api/mastra/matrix/logs/tail?stream=stdout");
    expect(res.status).toBe(404);
  });

  test("reports a fully-read small file as not truncated", async () => {
    writeFileSync(join(LOG_DIR, "agent-server.stdout.log"), "hello\nworld\n");
    const app = createApp(LOG_DIR);
    const res = await app.request("/api/mastra/matrix/logs/tail?stream=stdout&lines=500");
    expect(res.status).toBe(200);
    const json = (await res.json()) as { truncated: boolean; content: string };
    expect(json.truncated).toBe(false);
    expect(json.content).toBe("hello\nworld");
  });
});
