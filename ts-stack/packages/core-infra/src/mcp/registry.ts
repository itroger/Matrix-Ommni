import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ApprovalRiskLevel } from "@matrix-agent/shared-types";
import type { ImageGenProvider } from "../imagegen/imagegen-provider.ts";
import { assertPathInsideRoots, buildSafeReadOnlyInvocation } from "../security/path-guard.ts";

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
      description: "List recent Apple Notes titles on macOS via AppleScript.",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "number", default: 10 },
        },
      },
      execute: async (args) => {
        const limit = Math.min(Math.max(Number(args.limit ?? 10), 1), 50);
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
      description: "Read today's macOS Calendar events via AppleScript.",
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
      description: "Create a new note in macOS Notes app via AppleScript.",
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
        "Open Google Chrome (or default macOS browser) and search the web for a query.",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["query"],
        properties: {
          query: { type: "string", description: "Search keywords to look up in the browser" },
          browser: {
            type: "string",
            description:
              'macOS browser app name (allowlisted: Google Chrome, Safari, Firefox, Arc, Brave, Edge, etc.). Unknown names use the system default browser.',
          },
          engine: {
            type: "string",
            enum: ["google", "bing", "baidu"],
            description: "Search engine to use (defaults to google)",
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
      description: "Open a specific http/https URL in Google Chrome (or default macOS browser).",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string", description: "Full http:// or https:// URL to open" },
          browser: {
            type: "string",
            description:
              'macOS browser app name (allowlisted: Google Chrome, Safari, Firefox, Arc, Brave, Edge, etc.). Unknown names use the system default browser.',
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
      description: 'Launch or focus a macOS application by name (e.g. "Google Chrome", "Notes", "Calendar"). Requires user approval.',
      // `open -a <name>` can launch any installed app, so this cannot be
      // treated as a read-only/low-risk tool; medium routes it through the
      // approval gate on every call.
      riskLevel: "medium",
      inputSchema: {
        type: "object",
        required: ["appName"],
        properties: {
          appName: { type: "string", description: "macOS application name" },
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
        description: "Canvas width in pixels; must be a multiple of 16 (default 1024)",
      },
      height: {
        type: "number",
        description: "Canvas height in pixels; must be a multiple of 16 (default 1024)",
      },
      steps: {
        type: "number",
        description: "Sampling steps, 1–50 (default 16; 4 is fast, 16 is the trained optimum)",
      },
      seed: {
        type: "number",
        description: "Optional deterministic seed; omit for a random one",
      },
    };

    const upsampleProperty = {
      type: "boolean",
      description:
        "Prompt upsampling via the local FLUX 3 Klein PUP model (default on). " +
        "A short vivid request is enough — PUP expands it into the full scene caption the image model works best with. " +
        "Set false only when the prompt is already a finished caption that must be sent verbatim.",
    };

    this.registerTool({
      name: "image.generate",
      serverId: "builtin-imagegen",
      description:
        "Generate an image from a text request with the local FLUX 3 Image Klein model. " +
        "A short vivid request (subject, setting, mood) is enough: the FLUX 3 Klein prompt upsampler (PUP) expands it " +
        "into the detailed caption Klein works best with before sampling, and the response reports both prompts. " +
        "Takes 1–3 minutes; the result includes the saved file path and inline PNG data.",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: {
            type: "string",
            description: "The image request; short and concrete is fine (auto-expanded by PUP)",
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
        "Edit or compose images with the local FLUX 3 Image Klein model: takes 1–10 reference " +
        "image paths and a short description of the desired RESULT. The FLUX 3 Klein prompt upsampler (PUP) " +
        "sees the references too and expands the request into the grounded editing instruction Klein expects " +
        "(default on; disable with upsample=false to send the prompt verbatim). " +
        "Reference paths must be absolute paths of existing image files. Takes 1–3 minutes.",
      riskLevel: "low",
      inputSchema: {
        type: "object",
        required: ["prompt", "imagePaths"],
        properties: {
          prompt: {
            type: "string",
            description: "Short description of the target image (auto-expanded by PUP, grounded in the references)",
          },
          imagePaths: {
            type: "array",
            items: { type: "string" },
            description: "1–10 absolute paths of reference images (png/jpg/webp)",
          },
          upsample: upsampleProperty,
          ...sizeProperties,
        },
      },
      execute: async (args) => {
        const prompt = String(args.prompt ?? "").trim();
        if (!prompt) throw new Error("prompt is required");
        const rawPaths = Array.isArray(args.imagePaths) ? args.imagePaths : [];
        const imagePaths = rawPaths.map((p) => String(p)).filter(Boolean);
        if (imagePaths.length === 0) throw new Error("imagePaths must contain at least one path");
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
      description: "Inspect git status of a local workspace path.",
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
