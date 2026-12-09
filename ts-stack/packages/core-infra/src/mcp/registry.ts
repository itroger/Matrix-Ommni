import { realpathSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ApprovalRiskLevel } from "@matrix-agent/shared-types";
import type { ImageGenProvider } from "../imagegen/imagegen-provider.ts";
import {
  assertPathInsideRoots,
  buildSafeReadOnlyInvocation,
  isSensitiveFilePath,
} from "../security/path-guard.ts";

export interface MCPToolDefinition {
  name: string;
  serverId: string;
  description: string;
  riskLevel: ApprovalRiskLevel;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ExternalMCPServerConfig {
  id: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  defaultRiskLevel?: ApprovalRiskLevel;
}

/**
 * The FLUX image services only accept canvas dimensions that are positive
 * multiples of 16. Models routinely ask for screen resolutions (1920×1080),
 * so snap to the nearest valid multiple instead of letting the service
 * reject the request and fail the whole turn.
 */
function snapToMultipleOf16(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1024;
  return Math.max(16, Math.round(value / 16) * 16);
}

/** Escapes a value embedded inside an AppleScript double-quoted string. */
function escapeAppleScriptString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n");
}

/**
 * AppleScript joins returned lists with ", ", but macOS date strings already
 * contain commas (e.g. "December 7, 2026 at 10:00:00 AM"), which would shred
 * each event when split on ", " in TypeScript. Instead the scripts below join
 * list items with the ASCII unit separator (AppleScript `string id 31`,
 * "\x1f"), a control character that never appears in summaries, titles or
 * localized date strings.
 */
const APPLESCRIPT_LIST_SEPARATOR = "\x1f";

/** Default wall-clock budget for a single osascript invocation. */
const APPLESCRIPT_TIMEOUT_MS = 15_000;

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
}

/**
 * Spawns a subprocess and kills it after `timeoutMs`, so a hung osascript /
 * `open` call cannot block the agent forever. Bun.spawn has no built-in
 * timeout, hence the manual timer + kill race.
 */
async function spawnWithTimeout(
  argv: string[],
  timeoutMs: number,
  options?: { cwd?: string; env?: Record<string, string> },
): Promise<SpawnResult> {
  const proc = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    cwd: options?.cwd,
    env: options?.env ? { ...process.env, ...options.env } : undefined,
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Allowlisted macOS browser app names accepted by `open -a`.
 * `open -a <name>` launches any installed app by name, so an unvalidated
 * `browser` argument would let the model start arbitrary applications.
 * Unknown names fall back to the system default browser instead.
 */
const ALLOWED_BROWSER_APPS = new Set([
  "Google Chrome",
  "Chromium",
  "Safari",
  "Firefox",
  "Arc",
  "Brave Browser",
  "Microsoft Edge",
  "Opera",
  "DuckDuckGo",
]);

/** Returns the allowlisted browser name, or undefined to use the default browser. */
function resolveBrowserApp(input: unknown): string | undefined {
  const name = String(input ?? "Google Chrome").trim() || "Google Chrome";
  return ALLOWED_BROWSER_APPS.has(name) ? name : undefined;
}

/** Opens a URL in the given browser, falling back to the default browser. */
async function openUrlInBrowser(browser: string | undefined, url: string): Promise<void> {
  const argv = browser ? ["open", "-a", browser, url] : ["open", url];
  const { stderr, exitCode, timedOut } = await spawnWithTimeout(argv, 10_000);
  if (timedOut) throw new Error("Timed out opening browser after 10s");
  if (exitCode !== 0) {
    throw new Error(`Failed to open browser: ${stderr.trim()}`);
  }
}

async function runAppleScript(script: string): Promise<string> {
  const { stdout, stderr, exitCode, timedOut } = await spawnWithTimeout(
    ["osascript", "-e", script],
    APPLESCRIPT_TIMEOUT_MS,
  );
  if (timedOut) {
    throw new Error(`AppleScript timed out after ${APPLESCRIPT_TIMEOUT_MS / 1000}s`);
  }
  if (exitCode !== 0) {
    throw new Error(`AppleScript failed (${exitCode}): ${stderr.trim()}`);
  }
  return stdout.trim();
}

/** Splits AppleScript list output joined with the unit separator. */
function splitAppleScriptList(output: string): string[] {
  return output
    .split(APPLESCRIPT_LIST_SEPARATOR)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Central MCP Registry for Matrix Agent.
 * Hosts built-in macOS AppleScript tools (Calendar, Notes, Reminders) and Git helpers,
 * and mounts external stdio MCP servers via `@modelcontextprotocol/sdk`.
 */
export class MCPRegistry {
  private readonly tools = new Map<string, MCPToolDefinition>();
  private readonly externalClients = new Map<string, Client>();
  private readonly allowedWorkspaceRoots: string[] | undefined;

  constructor(options?: {
    enableAppleScripts?: boolean;
    /**
     * Roots (OMNI_WORKSPACE_ROOTS) that filesystem-touching builtin tools like
     * git.status may operate on. When omitted the tools fail closed instead of
     * silently gaining access to the whole filesystem.
     */
    allowedWorkspaceRoots?: string[];
    /** Local image-generation service; registers image.generate/image.edit. */
    imageGen?: ImageGenProvider;
  }) {
    this.allowedWorkspaceRoots = options?.allowedWorkspaceRoots;
    if (options?.enableAppleScripts ?? true) {
      this.registerBuiltInMacOSTools();
    }
    this.registerBuiltInGitTools();
    if (options?.imageGen) {
      this.registerBuiltInImageTools(options.imageGen);
    }
  }

  registerTool(tool: MCPToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  listTools(): MCPToolDefinition[] {
    return Array.from(this.tools.values());
  }

  getTool(name: string): MCPToolDefinition | undefined {
    return this.tools.get(name);
  }

  async invokeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`MCP tool not found: ${name}`);
    }
    return tool.execute(args);
  }

  /**
   * Connects an external stdio MCP server and registers all of its exposed tools.
   */
  async mountStdioServer(config: ExternalMCPServerConfig): Promise<string[]> {
    const transport = new StdioClientTransport({
      command: config.command,
      args: config.args,
      env: config.env,
    });
    const client = new Client(
      { name: "matrix-agent-mcp-host", version: "0.1.0" },
      { capabilities: {} },
    );
    await client.connect(transport);
    this.externalClients.set(config.id, client);

    const { tools } = await client.listTools();
    const registeredNames: string[] = [];

    for (const remoteTool of tools) {
      const namespaced = `${config.id}.${remoteTool.name}`;
      this.registerTool({
        name: namespaced,
        serverId: config.id,
        description: remoteTool.description ?? "",
        // Third-party tool behavior is unknowable: default to "high" so every
        // call must pass the approval gate unless the operator explicitly
        // lowers the level via `defaultRiskLevel` in the server config.
        riskLevel: config.defaultRiskLevel ?? "high",
        inputSchema: (remoteTool.inputSchema as Record<string, unknown>) ?? {},
        execute: async (args) => {
          return client.callTool({
            name: remoteTool.name,
            arguments: args,
          });
        },
      });
      registeredNames.push(namespaced);
    }

    return registeredNames;
  }

  async closeAll(): Promise<void> {
    await Promise.all(
      Array.from(this.externalClients.values()).map((client) => client.close().catch(() => {})),
    );
    this.externalClients.clear();
  }

  private registerBuiltInMacOSTools(): void {
    this.registerTool({
      name: "apple.notes.list",
      serverId: "builtin-apple",
      description: "通过 AppleScript 列出 macOS 备忘录中最近的标题。",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 10 },
        },
      },
      execute: async (args) => {
        const rawLimit = Number(args.limit ?? 10);
        const limit = Number.isFinite(rawLimit)
          ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50)
          : 10;
        const script = `
          set noteTitles to {}
          tell application "Notes"
            set allNotes to notes
            set maxCount to ${limit}
            if (count of allNotes) < maxCount then set maxCount to (count of allNotes)
            repeat with i from 1 to maxCount
              set end of noteTitles to name of item i of allNotes
            end repeat
          end tell
          set AppleScript's text item delimiters to string id 31
          return noteTitles as string
        `;
        const output = await runAppleScript(script);
        return { titles: splitAppleScriptList(output) };
      },
    });

    this.registerTool({
      name: "apple.calendar.today",
      serverId: "builtin-apple",
      description: "通过 AppleScript 读取 macOS 日历中今日的日程事件。",
      riskLevel: "low",
      inputSchema: { type: "object", properties: {} },
      execute: async () => {
        const script = `
          set todayStart to current date
          set time of todayStart to 0
          set todayEnd to todayStart + (1 * days)
          set results to {}
          tell application "Calendar"
            repeat with cal in calendars
              set evts to (every event of cal whose start date >= todayStart and start date < todayEnd)
              repeat with e in evts
                set end of results to (summary of e & " @ " & (start date of e as string))
              end repeat
            end repeat
          end tell
          set AppleScript's text item delimiters to string id 31
          return results as string
        `;
        const output = await runAppleScript(script);
        return { events: splitAppleScriptList(output) };
      },
    });

    this.registerTool({
      name: "apple.notes.create",
      serverId: "builtin-apple",
      description: "通过 AppleScript 在 macOS 备忘录中创建一条新备忘。",
      riskLevel: "medium",
      inputSchema: {
        type: "object",
        required: ["title", "body"],
        properties: {
          title: { type: "string" },
          body: { type: "string" },
        },
      },
      execute: async (args) => {
        const title = escapeAppleScriptString(String(args.title ?? "Untitled"));
        const body = escapeAppleScriptString(String(args.body ?? ""));
        const script = `
          tell application "Notes"
            make new note at folder "Notes" with properties {name:"${title}", body:"${body}"}
          end tell
        `;
        await runAppleScript(script);
        return { created: true, title };
      },
    });

    this.registerTool({
      name: "apple.browser.search",
      serverId: "builtin-apple",
      description:
        "打开 Google Chrome（或 macOS 默认浏览器）并在网页中搜索查询内容。",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "要在浏览器中搜索的关键词" },
          browser: {
            type: "string",
            description:
              "macOS 浏览器应用名称（白名单：Google Chrome、Safari、Firefox、Arc、Brave、Edge 等）。未知名称将使用系统默认浏览器。",
          },
          engine: {
            type: "string",
            enum: ["google", "bing", "baidu"],
            description: "要使用的搜索引擎（默认为 google）",
          },
        },
      },
      execute: async (args) => {
        const query = String(args.query ?? "").trim();
        if (!query) throw new Error("query is required");
        const browser = resolveBrowserApp(args.browser);
        const engine = String(args.engine ?? "google").toLowerCase();

        const encoded = encodeURIComponent(query);
        const url =
          engine === "baidu"
            ? `https://www.baidu.com/s?wd=${encoded}`
            : engine === "bing"
              ? `https://www.bing.com/search?q=${encoded}`
              : `https://www.google.com/search?q=${encoded}`;

        await openUrlInBrowser(browser, url);
        return { opened: true, browser: browser ?? "default", url, query };
      },
    });

    this.registerTool({
      name: "apple.browser.open_url",
      serverId: "builtin-apple",
      description: "在 Google Chrome（或 macOS 默认浏览器）中打开指定的 http/https 网址。",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "要打开的完整 http:// 或 https:// 网址" },
          browser: {
            type: "string",
            description:
              "macOS 浏览器应用名称（白名单：Google Chrome、Safari、Firefox、Arc、Brave、Edge 等）。未知名称将使用系统默认浏览器。",
          },
        },
      },
      execute: async (args) => {
        const rawUrl = String(args.url ?? "").trim();
        if (!/^https?:\/\//i.test(rawUrl)) {
          throw new Error("URL must start with http:// or https://");
        }
        const browser = resolveBrowserApp(args.browser);
        await openUrlInBrowser(browser, rawUrl);
        return { opened: true, browser: browser ?? "default", url: rawUrl };
      },
    });

    this.registerTool({
      name: "apple.app.open",
      serverId: "builtin-apple",
      description: "按名称启动或聚焦一个 macOS 应用（例如“Google Chrome”、“备忘录”、“日历”）。需要用户批准。",
      // `open -a <name>` can launch any installed app, so this cannot be
      // treated as a read-only/low-risk tool; medium routes it through the
      // approval gate on every call.
      riskLevel: "medium",
      inputSchema: {
        type: "object",
        required: ["appName"],
        properties: {
          appName: { type: "string", description: "macOS 应用名称" },
        },
      },
      execute: async (args) => {
        const appName = String(args.appName ?? "").trim();
        if (!appName) throw new Error("appName is required");
        const { stderr, exitCode, timedOut } = await spawnWithTimeout(["open", "-a", appName], 10_000);
        if (timedOut) throw new Error(`Timed out opening app "${appName}" after 10s`);
        if (exitCode !== 0) {
          throw new Error(`Failed to open app "${appName}": ${stderr.trim()}`);
        }
        return { opened: true, appName };
      },
    });
  }

  private registerBuiltInImageTools(imageGen: ImageGenProvider): void {
    const sizeProperties = {
      width: {
        type: "number",
        description: "画布宽度（像素）；必须是 16 的倍数（默认 1024）",
      },
      height: {
        type: "number",
        description: "画布高度（像素）；必须是 16 的倍数（默认 1024）",
      },
      steps: {
        type: "number",
        description: "采样步数，1–50（默认 16；4 较快，16 为训练最佳值）",
      },
      seed: {
        type: "number",
        description: "可选的固定随机种子；省略则随机生成",
      },
    };

    const upsampleProperty = {
      type: "boolean",
      description:
        "通过本地 FLUX 3 Klein PUP 模型进行提示词扩写（默认开启）。" +
        "只需简短生动的描述——PUP 会将其扩写为图像模型最擅长的完整场景说明。" +
        "仅当提示词已是必须原样发送的完整说明时才设为 false。",
    };

    this.registerTool({
      name: "image.generate",
      serverId: "builtin-imagegen",
      description:
        "使用本地 FLUX 3 Image Klein 模型根据文字请求生成图像。" +
        "只需简短生动的描述（主体、场景、氛围）：FLUX 3 Klein 提示词扩写器（PUP）会在采样前" +
        "将其扩写为 Klein 最擅长的详细说明，响应中会同时返回扩写前后的两个提示词。" +
        "耗时约 1–3 分钟；结果包含保存的文件路径和内联 PNG 数据。",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "图像请求；简短具体即可（由 PUP 自动扩写）",
          },
          upsample: upsampleProperty,
          ...sizeProperties,
        },
      },
      execute: async (args) => {
        const prompt = String(args.prompt ?? "").trim();
        if (!prompt) throw new Error("prompt is required");
        const result = await imageGen.generate({
          prompt,
          // The FLUX service requires multiples of 16; models often ask for
          // screen resolutions like 1920×1080. Snap instead of rejecting —
          // a 1080 request renders as 1088, not a failed turn.
          ...(args.width !== undefined ? { width: snapToMultipleOf16(Number(args.width)) } : {}),
          ...(args.height !== undefined ? { height: snapToMultipleOf16(Number(args.height)) } : {}),
          ...(args.steps !== undefined ? { steps: Number(args.steps) } : {}),
          ...(args.seed !== undefined ? { seed: Number(args.seed) } : {}),
          ...(args.upsample !== undefined ? { upsample: Boolean(args.upsample) } : {}),
        });
        return result;
      },
    });

    this.registerTool({
      name: "image.edit",
      serverId: "builtin-imagegen",
      description:
        "使用本地 FLUX 3 Image Klein 模型编辑或合成图像：接收 1–10 个参考图像路径，" +
        "以及一段对期望结果的简短描述。FLUX 3 Klein 提示词扩写器（PUP）同样会参考这些图像，" +
        "将请求扩写为 Klein 期望的、基于参考图像的编辑指令" +
        "（默认开启；设置 upsample=false 可原样发送提示词）。" +
        "参考路径必须是已存在图像文件的绝对路径。耗时约 1–3 分钟。",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["prompt", "imagePaths"],
        properties: {
          prompt: {
            type: "string",
            description: "对目标图像的简短描述（由 PUP 自动扩写，并基于参考图像）",
          },
          imagePaths: {
            type: "array",
            items: { type: "string" },
            description: "1–10 个参考图像的绝对路径（png/jpg/webp）",
          },
          upsample: upsampleProperty,
          ...sizeProperties,
        },
      },
      execute: async (args) => {
        const prompt = String(args.prompt ?? "").trim();
        if (!prompt) throw new Error("prompt is required");
        if (!this.allowedWorkspaceRoots || this.allowedWorkspaceRoots.length === 0) {
          throw new Error(
            "image.edit is disabled: no allowed workspace roots configured (OMNI_WORKSPACE_ROOTS)",
          );
        }
        const rawPaths = Array.isArray(args.imagePaths) ? args.imagePaths : [];
        const rawImagePaths = rawPaths.map((p) => String(p)).filter(Boolean);
        if (rawImagePaths.length === 0) {
          throw new Error("imagePaths must contain at least one path");
        }
        const imagePaths = rawImagePaths.map((p) => {
          const validated = assertPathInsideRoots(this.allowedWorkspaceRoots!, p);
          let realTarget = validated;
          try {
            realTarget = realpathSync(validated);
          } catch {
            // File may not exist yet; assertPathInsideRoots already checked nearest ancestor.
          }
          if (
            isSensitiveFilePath(p) ||
            isSensitiveFilePath(validated) ||
            isSensitiveFilePath(realTarget)
          ) {
            throw new Error(`Refusing to read sensitive file path: ${p}`);
          }
          return validated;
        });
        const result = await imageGen.edit({
          prompt,
          imagePaths,
          ...(args.width !== undefined ? { width: snapToMultipleOf16(Number(args.width)) } : {}),
          ...(args.height !== undefined ? { height: snapToMultipleOf16(Number(args.height)) } : {}),
          ...(args.steps !== undefined ? { steps: Number(args.steps) } : {}),
          ...(args.seed !== undefined ? { seed: Number(args.seed) } : {}),
          ...(args.upsample !== undefined ? { upsample: Boolean(args.upsample) } : {}),
        });
        return result;
      },
    });
  }

  private registerBuiltInGitTools(): void {
    this.registerTool({
      name: "git.status",
      serverId: "builtin-git",
      description: "查看本地工作区路径的 git 状态。",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["workspacePath"],
        properties: {
          workspacePath: { type: "string" },
        },
      },
      execute: async (args) => {
        // Callers historically passed either `workspacePath` or `cwd`.
        const requested =
          args.workspacePath !== undefined ? args.workspacePath : args.cwd;
        // Fail closed: without configured roots there is no safe way to know
        // which directories this "read-only" tool may inspect.
        if (!this.allowedWorkspaceRoots || this.allowedWorkspaceRoots.length === 0) {
          throw new Error(
            "git.status is disabled: no allowed workspace roots configured (OMNI_WORKSPACE_ROOTS)",
          );
        }
        const cwd = assertPathInsideRoots(
          this.allowedWorkspaceRoots,
          String(requested ?? process.cwd()),
        );
        // Never let repo config inject an external diff / pager / fsmonitor
        // helper into this "read-only" inspection command.
        const invocation = buildSafeReadOnlyInvocation("git status --short --branch", {
          root: cwd,
        });
        if (!invocation) {
          throw new Error("git status command was rejected by the path guard");
        }
        const { stdout, stderr, exitCode, timedOut } = await spawnWithTimeout(
          invocation.argv,
          15_000,
          { cwd, env: invocation.env },
        );
        if (timedOut) throw new Error("git status timed out after 15s");
        if (exitCode !== 0) {
          throw new Error(`git status failed: ${stderr.trim()}`);
        }
        return { status: stdout.trim() };
      },
    });
  }
}
