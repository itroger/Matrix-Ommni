import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCalendarEvent, readCalendarToday } from "../src/mastra/mcp/calendar.ts";
import { MatrixMCPHub } from "../src/mastra/mcp/mastra-mcp.ts";

const ok = { stdout: "", stderr: "", exitCode: 0, timedOut: false };
const host = { platform: "darwin", release: "23.0", root: "" } as const;

test("Calendar builds a signed app once and separates empty days, events and authorization errors", async () => {
  const root = await mkdtemp(join(tmpdir(), "matrix-test-cal-"));
  let builds = 0;
  let response = "[]";
  let timedOut = false;
  let output = "";
  const query = () =>
    readCalendarToday(
      async (argv) => {
        if (argv[1] === "--find") return { ...ok, stdout: "/usr/bin/swiftc" };
        if (argv[0] === "/usr/bin/xcrun") {
          builds++;
          expect(argv).toContain("macosx");
          await writeFile(argv.at(-1)!, "test");
        } else if (argv[0] === "/usr/bin/codesign") {
          const plist = await readFile(join(argv.at(-1)!, "Contents/Info.plist"), "utf8");
          expect(plist).toContain("NSCalendarsFullAccessUsageDescription");
          expect(plist).toContain("com.matrix-agent.calendar");
        } else {
          expect(argv[0]).toBe("/usr/bin/open");
          expect(argv).toContain("-W");
          output = argv[argv.indexOf("--stdout") + 1]!;
          await writeFile(output, response);
        }
        return { ...ok, timedOut };
      },
      { ...host, root },
    );
  try {
    expect(await query()).toEqual([]);
    const entries = ["跨天, 会议 @ 2026-12-18 23:00", "假期 @ 全天", "重复例会 @ 2026-12-19 09:00"];
    response = JSON.stringify(entries);
    expect(await query()).toEqual(entries);
    expect(await Bun.file(output).exists()).toBe(false);
    response = JSON.stringify({ error: "无法读取日历" });
    await expect(query()).rejects.toThrow("无法读取日历");
    response = "";
    await expect(query()).rejects.toThrow("未返回数据");
    timedOut = true;
    await expect(query()).rejects.toThrow("超时");
    expect(builds).toBe(1);
    expect(await Bun.file(output).exists()).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("only unsupported hosts use Calendar automation", async () => {
  const root = await mkdtemp(join(tmpdir(), "matrix-test-cal-"));
  try {
    expect(
      await readCalendarToday(async () => ({ ...ok, exitCode: 1 }), { ...host, root }),
    ).toBeNull();
    expect(
      await readCalendarToday(
        async () => {
          throw new Error("unexpected build");
        },
        { ...host, root, release: "22.0" },
      ),
    ).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("calendar creation is an approval-gated native Mastra tool", () => {
  const hub = new MatrixMCPHub({ enableAppleScripts: true });
  expect(hub.getAgentTools().apple_calendar_create?.requireApproval).toBe(true);
  const tool = hub.listTools().find((tool) => tool.name === "apple.calendar.create");
  expect(tool?.riskLevel).toBe("medium");
  expect(tool?.inputSchema.required).toEqual(["title", "start"]);
  expect(
    new MatrixMCPHub({ enableAppleScripts: false }).getTool("apple.calendar.create"),
  ).toBeUndefined();
});

test("rejects invalid times and empty titles before launching any app", async () => {
  const event = { title: "例会", start: "2026-12-20T09:00", end: "2026-12-20T08:30" };
  let calls = 0;
  const run = async () => {
    calls++;
    return ok;
  };
  for (const input of [
    event,
    { ...event, title: "  " },
    { ...event, end: "2026-02-30T10:00" },
    { ...event, end: event.start },
  ]) {
    await expect(createCalendarEvent(run, input, host)).rejects.toThrow();
  }
  expect(calls).toBe(0);
});

test("creation uses private stdin and requires a save receipt even for fast exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "matrix-test-cal-"));
  const event = {
    title: '例会 "A"',
    start: "2026-12-20T09:00+08:00",
    end: "2026-12-20T10:00+08:00",
    notes: "私人备注",
  };
  let response: unknown = { eventId: "abc", calendar: "工作" };
  let input = "";
  let writes = 0;
  let singleTime = false;
  const run = async (argv: string[]) => {
    if (argv[1] === "--find") return { ...ok, stdout: "swiftc" };
    if (argv[0] === "/usr/bin/xcrun") await writeFile(argv.at(-1)!, "test");
    if (argv[0] === "/usr/bin/open") {
      writes++;
      expect(argv.slice(-2)).toEqual(["--args", "create"]);
      expect(argv.join(" ")).not.toContain(event.notes);
      input = argv[argv.indexOf("--stdin") + 1]!;
      const payload = JSON.parse(await readFile(input, "utf8"));
      if (singleTime) expect(payload.end - payload.start).toBe(1800);
      else
        expect(payload).toEqual({
          ...event,
          start: Date.parse("2026-12-20T01:00Z") / 1000,
          end: Date.parse("2026-12-20T02:00Z") / 1000,
        });
      await writeFile(argv[argv.indexOf("--stdout") + 1]!, JSON.stringify(response));
      return { ...ok, exitCode: 1, stderr: "GetProcessPID failed" };
    }
    return ok;
  };
  try {
    const create = () => createCalendarEvent(run, event, { ...host, root });
    expect(await create()).toMatchObject({ created: true, eventId: "abc", calendar: "工作" });
    expect(await Bun.file(input).exists()).toBe(false);
    response = { error: "日历只读" };
    await expect(create()).rejects.toThrow("日历只读");
    response = [];
    await expect(create()).rejects.toThrow();
    expect(writes).toBe(3);
    singleTime = true;
    response = { eventId: "xyz", calendar: "工作" };
    const saved = await createCalendarEvent(
      run,
      { title: "下班", start: "2026-12-19T18:00" },
      { ...host, root },
    );
    expect(Date.parse(saved.end)).toBe(Date.parse("2026-12-19T18:30"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
