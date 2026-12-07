import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ApprovalRiskLevel } from "@matrix-agent/shared-types";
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

/** Escapes a value embedded inside an AppleScript double-quoted string. */
function escapeAppleScriptString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n");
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
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(`Failed to open browser: ${stderr.trim()}`);
  }
}

async function runAppleScript(script: string): Promise<string> {
  const proc = Bun.spawn(["osascript", "-e", script], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`AppleScript failed (${exitCode}): ${stderr.trim()}`);
  }
  return stdout.trim();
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
  }) {
    this.allowedWorkspaceRoots = options?.allowedWorkspaceRoots;
    if (options?.enableAppleScripts ?? true) {
      this.registerBuiltInMacOSTools();
    }
    this.registerBuiltInGitTools();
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
          tell application "Notes"
            set noteTitles to {}
            set allNotes to notes
            set maxCount to ${limit}
            if (count of allNotes) < maxCount then set maxCount to (count of allNotes)
            repeat with i from 1 to maxCount
              set end of noteTitles to name of item i of allNotes
            end repeat
            return noteTitles
          end tell
        `;
        const output = await runAppleScript(script);
        return { titles: output ? output.split(", ") : [] };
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
          tell application "Calendar"
            set results to {}
            repeat with cal in calendars
              set evts to (every event of cal whose start date >= todayStart and start date < todayEnd)
              repeat with e in evts
                set end of results to (summary of e & " @ " & (start date of e as string))
              end repeat
            end repeat
            return results
          end tell
        `;
        const output = await runAppleScript(script);
        return { events: output ? output.split(", ") : [] };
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
        const proc = Bun.spawn(["open", "-a", appName], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stderr, exitCode] = await Promise.all([
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0) {
          throw new Error(`Failed to open app "${appName}": ${stderr.trim()}`);
        }
        return { opened: true, appName };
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
        const proc = Bun.spawn(invocation.argv, {
          cwd,
          env: { ...process.env, ...invocation.env },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (exitCode !== 0) {
          throw new Error(`git status failed: ${stderr.trim()}`);
        }
        return { status: stdout.trim() };
      },
    });
  }
}
