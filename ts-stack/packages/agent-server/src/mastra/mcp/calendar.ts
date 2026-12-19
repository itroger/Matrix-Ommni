import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, release, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

// Keep the script in the server bundle. EventKit expands recurring occurrences
// and uses the local calendar's day boundaries, including DST transitions.
const calendarScript = `
import EventKit
import Foundation

func fail(_ message: String) -> Never {
    FileHandle.standardOutput.write((try? JSONEncoder().encode(["error": message])) ?? Data())
    exit(1)
}

let store = EKEventStore()
let permissionHint = "无法访问日历。请在系统设置 → 隐私与安全性 → 日历中，为 Matrix Calendar 允许完全访问。"
if #available(macOS 14, *) {
    if EKEventStore.authorizationStatus(for: .event) == .notDetermined {
        do {
            guard try await store.requestFullAccessToEvents() else { fail(permissionHint) }
        } catch {
            fail(permissionHint + error.localizedDescription)
        }
    }
    guard EKEventStore.authorizationStatus(for: .event) == .fullAccess else { fail(permissionHint) }
} else {
    fail("需要 macOS 14 或更高版本。")
}

guard !store.calendars(for: .event).isEmpty else {
    fail("没有可读取的日历，请检查服务所在 Mac 的日历账户和同步状态。")
}
struct NewEvent: Decodable {
    let title: String
    let start: Double
    let end: Double
    let location: String?
    let notes: String?
}

if CommandLine.arguments.dropFirst().first == "create" {
    let input = FileHandle.standardInput.readDataToEndOfFile()
    guard let request = try? JSONDecoder().decode(NewEvent.self, from: input),
          !request.title.isEmpty, request.end > request.start else {
        fail("日程标题或时间无效。")
    }
    guard let calendar = store.defaultCalendarForNewEvents, calendar.allowsContentModifications else {
        fail("没有可写的默认日历，请在 Mac 日历设置中选择可写的默认日历。")
    }
    let event = EKEvent(eventStore: store)
    event.calendar = calendar
    event.title = request.title
    event.startDate = Date(timeIntervalSince1970: request.start)
    event.endDate = Date(timeIntervalSince1970: request.end)
    event.location = request.location
    event.notes = request.notes
    do {
        try store.save(event, span: .thisEvent, commit: true)
    } catch {
        fail("创建日程失败：" + error.localizedDescription)
    }
    guard let id = event.eventIdentifier else {
        fail("日程已保存但未返回标识，请检查日历，勿重复创建。")
    }
    FileHandle.standardOutput.write(try JSONEncoder().encode(["eventId": id, "calendar": calendar.title]))
    exit(0)
}

guard let day = Calendar.current.dateInterval(of: .day, for: Date()) else {
    fail("无法确定本地日期范围。")
}
let predicate = store.predicateForEvents(withStart: day.start, end: day.end, calendars: nil)
let formatter = DateFormatter()
formatter.dateFormat = "yyyy-MM-dd HH:mm"
let events = store.events(matching: predicate)
    .filter { $0.status != .canceled && $0.startDate < day.end &&
        ($0.endDate > day.start || $0.startDate == day.start) }
    .sorted { $0.startDate < $1.startDate }
    .map { event in
        let time = event.isAllDay ? "全天" : formatter.string(from: event.startDate)
        return (event.title ?? "无标题") + " @ " + time
    }
FileHandle.standardOutput.write(try JSONEncoder().encode(events))
`;

type CalendarRunner = (
  argv: string[],
  timeout: number,
) => Promise<{
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}>;

// LaunchServices needs a stable bundle identity and a calendar usage description.
// Running swift -e inherits the terminal or background service's privacy identity.
const info = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>com.matrix-agent.calendar</string>
<key>CFBundleName</key><string>Matrix Calendar</string>
<key>CFBundleExecutable</key><string>MatrixCalendar</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>LSUIElement</key><true/>
<key>NSCalendarsFullAccessUsageDescription</key><string>Matrix 查询今天的日程、生成每日简报，并在授权后创建日历事件。</string>
</dict></plist>`;

async function calendarApp(run: CalendarRunner, root: string) {
  const version = createHash("sha256")
    .update(info + calendarScript)
    .digest("hex")
    .slice(0, 16);
  const app = join(root, version, "Matrix Calendar.app");
  const binary = "Contents/MacOS/MatrixCalendar";
  if (existsSync(join(app, binary))) return app;
  const sdk = await run(["/usr/bin/xcrun", "--find", "swiftc"], 5000);
  if (sdk.exitCode !== 0 || !sdk.stdout.trim()) return null;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, "build-"));
  try {
    const bundle = join(stage, "Matrix Calendar.app");
    await mkdir(join(bundle, "Contents/MacOS"), { recursive: true });
    await writeFile(join(bundle, "Contents/Info.plist"), info);
    const source = join(stage, "main.swift");
    await writeFile(source, calendarScript);
    const build = await run(
      ["/usr/bin/xcrun", "--sdk", "macosx", "swiftc", source, "-o", join(bundle, binary)],
      60000,
    );
    if (build.timedOut || build.exitCode !== 0)
      throw new Error(`日历组件编译失败，请检查 Xcode 命令行工具。${build.stderr.slice(-400)}`);
    const sign = await run(["/usr/bin/codesign", "--force", "--sign", "-", bundle], 10000);
    if (sign.timedOut || sign.exitCode !== 0)
      throw new Error(`日历组件签名失败。${sign.stderr.slice(-400)}`);
    await mkdir(join(root, version), { recursive: true });
    try {
      await rename(bundle, app);
    } catch (error) {
      // Another concurrent first query may have published the same build.
      if (!existsSync(join(app, binary))) throw error;
    }
    return app;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

const calendarHost = {
  root: join(homedir(), "Library/Caches/com.matrix-agent.calendar"),
  platform: process.platform,
  release: release(),
};

const dateTime = z
  .union([
    z.iso.datetime({ local: true, offset: true }),
    z.iso.datetime({ offset: true, precision: -1 }),
  ])
  .describe("ISO 8601 日期时间，无偏移量时按 Mac 本地时间，例如 2026-12-20T09:30");
export const calendarEventSchema = z
  .object({
    title: z.string().trim().min(1).describe("日程标题"),
    start: dateTime,
    end: dateTime.optional().describe("结束时间，用户未指定时省略，默认持续 30 分钟"),
    location: z.string().optional(),
    notes: z.string().optional(),
  })
  .strict();

type CalendarEvent = z.infer<typeof calendarEventSchema>;

export async function readCalendarToday(run: CalendarRunner, host = calendarHost) {
  const data = await runCalendar(run, host);
  return data === null ? null : z.array(z.string()).parse(data);
}

export async function createCalendarEvent(
  run: CalendarRunner,
  input: CalendarEvent,
  host = calendarHost,
) {
  const event = calendarEventSchema.parse(input);
  const start = Date.parse(event.start) / 1000;
  const end = event.end === undefined ? start + 30 * 60 : Date.parse(event.end) / 1000;
  if (!(end > start)) throw new Error("日程结束时间必须晚于开始时间。");
  const data = await runCalendar(run, host, JSON.stringify({ ...event, start, end }));
  if (data === null) throw new Error("创建日程需要 macOS 14 及以上版本和 Swift 工具链。");
  const saved = z.object({ eventId: z.string().min(1), calendar: z.string() }).parse(data);
  return {
    created: true,
    ...saved,
    title: event.title,
    start: event.start,
    end: event.end ?? new Date(end * 1000).toISOString(),
  };
}

async function runCalendar(
  run: CalendarRunner,
  host: typeof calendarHost,
  request?: string,
): Promise<unknown> {
  if (host.platform !== "darwin") throw new Error("请在 Mac 上运行 Matrix 服务以访问日历。");
  if (Number.parseInt(host.release, 10) < 23) return null;
  const app = await calendarApp(run, host.root);
  if (!app) return null;
  // open reports launch status only. Read the helper's own result in a private directory.
  const dir = await mkdtemp(join(tmpdir(), "matrix-calendar-"));
  try {
    const output = join(dir, "result.json");
    await writeFile(output, "", { mode: 0o600 });
    const argv = ["/usr/bin/open", "-W", "-n", "-g", "--stdout", output];
    if (request) {
      const input = join(dir, "request.json");
      await writeFile(input, request, { mode: 0o600 });
      argv.push("--stdin", input, app, "--args", "create");
    } else argv.push(app);
    const result = await run(argv, 60000);
    if (result.timedOut)
      throw new Error(
        request
          ? "创建日程超时，结果未知。请先检查日历，勿自动重试。"
          : "日历读取超时，请检查 Mac 上的 Matrix Calendar 授权提示后重试。",
      );
    // A short-lived helper can finish before open -W attaches. Its private response
    // is authoritative even when LaunchServices reports GetProcessPID failed.
    const raw = await readFile(output, "utf8");
    if (!raw && result.exitCode !== 0)
      throw new Error(`无法启动 Matrix Calendar，请确认已登录 Mac 桌面。${result.stderr.trim()}`);
    if (!raw) throw new Error("Matrix Calendar 未返回数据，请检查日历权限并重试。");
    const data: unknown = JSON.parse(raw);
    const failure = z.object({ error: z.string() }).safeParse(data);
    if (failure.success) throw new Error(failure.data.error);
    if (data === null) throw new Error("日历组件返回无效结果。");
    return data;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
