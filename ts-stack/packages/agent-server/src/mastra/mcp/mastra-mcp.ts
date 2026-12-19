import { realpathSync } from "node:fs";
import type { MCPServerBase } from "@mastra/core/mcp";
import { createTool, type Tool } from "@mastra/core/tools";
import { type MastraMCPServerDefinition, MCPClient, MCPServer } from "@mastra/mcp";
import {
  assertPathInsideRoots,
  buildSafeReadOnlyInvocation,
  type ImageGenProvider,
  isSensitiveFilePath,
} from "@matrix-agent/core-infra";
import type { ApprovalRiskLevel } from "@matrix-agent/shared-types";
import { z } from "zod";
import { calendarEventSchema, createCalendarEvent, readCalendarToday } from "./calendar.ts";

export interface MCPToolDefinition {
  name: string;
  serverId: string;
  description: string;
  riskLevel: ApprovalRiskLevel;
  inputSchema: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ExternalStdioMCPServerConfig {
  id: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  defaultRiskLevel?: ApprovalRiskLevel;
  timeout?: number;
}

export interface ExternalHttpMCPServerConfig {
  id: string;
  url: string | URL;
  headers?: Record<string, string>;
  defaultRiskLevel?: ApprovalRiskLevel;
  timeout?: number;
}

export type ExternalMCPServerConfig = ExternalStdioMCPServerConfig | ExternalHttpMCPServerConfig;

export interface MCPServerSummary {
  id: string;
  name: string;
  version: string;
  kind: "builtin" | "external";
  transport: "in-process" | "stdio" | "http";
  toolCount: number;
  connected: boolean;
  error?: string;
}

export interface MatrixMCPHubOptions {
  enableAppleScripts?: boolean;
  /**
   * Roots (OMNI_WORKSPACE_ROOTS) that filesystem-touching builtin tools like
   * git.status and image.edit may operate on. When omitted the tools fail
   * closed instead of silently gaining access to the whole filesystem.
   */
  allowedWorkspaceRoots?: string[];
  /** Local image-generation service; registers image.generate/image.edit. */
  imageGen?: ImageGenProvider;
  /** Optional external MCP servers (stdio or Streamable HTTP) to mount via MCPClient. */
  externalServers?: ExternalMCPServerConfig[];
  /** Default timeout in ms for external MCPClient connections/requests. */
  clientTimeoutMs?: number;
}

/**
 * Parses `MCP_SERVERS_JSON` into `ExternalMCPServerConfig[]`.
 * The canonical shape is a JSON object keyed by server id.
 */
export function parseExternalMCPServersEnv(raw?: string): ExternalMCPServerConfig[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    console.warn(
      `[Matrix MCP] Ignoring invalid MCP_SERVERS_JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }

  const stringMap = z
    .record(z.string(), z.unknown())
    .optional()
    .transform((value) =>
      value
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, String(item)]))
        : undefined,
    );

  const ServerEntrySchema = z.object({
    id: z.string().trim().min(1).optional(),
    command: z.string().trim().min(1).optional(),
    args: z
      .array(z.unknown())
      .optional()
      .transform((value) => (value ?? []).map(String)),
    env: stringMap,
    url: z.string().trim().min(1).optional(),
    headers: stringMap,
    defaultRiskLevel: z.enum(["low", "medium", "high"]).optional(),
    timeout: z.number().finite().positive().optional(),
  });

  const normalizeEntry = (id: string, entry: unknown): ExternalMCPServerConfig | null => {
    const parsedEntry = ServerEntrySchema.safeParse(entry);
    if (!parsedEntry.success) return null;
    const server = parsedEntry.data;
    const serverId = server.id ?? id.trim();
    if (!serverId) return null;

    if (server.command) {
      return {
        id: serverId,
        command: server.command,
        args: server.args,
        env: server.env,
        defaultRiskLevel: server.defaultRiskLevel,
        timeout: server.timeout,
      };
    }

    if (server.url) {
      return {
        id: serverId,
        url: server.url,
        headers: server.headers,
        defaultRiskLevel: server.defaultRiskLevel,
        timeout: server.timeout,
      };
    }

    return null;
  };

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    console.warn("[Matrix MCP] Ignoring MCP_SERVERS_JSON: expected an object keyed by server id");
    return [];
  }

  const results: ExternalMCPServerConfig[] = [];
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const normalized = normalizeEntry(key, value);
    if (normalized) results.push(normalized);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Built-in tool execution helpers
// ---------------------------------------------------------------------------

/**
 * The FLUX image services only accept canvas dimensions that are positive
 * multiples of 16. Models routinely ask for screen resolutions (1920x1080),
 * so snap to the nearest valid multiple instead of letting the service
 * reject the request and fail the whole turn.
 */
function snapToMultipleOf16(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1024;
  return Math.max(16, Math.round(value / 16) * 16);
}

/** Escapes a value embedded inside an AppleScript double-quoted string. */
function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");
}

/**
 * AppleScript joins returned lists with ", ", but macOS date strings already
 * contain commas (e.g. "December 7, 2026 at 10:00:00 AM"), which would shred
 * each event when split on ", " in TypeScript. Instead the scripts below join
 * list items with the ASCII unit separator (AppleScript `string id 31`, "\x1f").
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

function resolveBrowserApp(input: unknown): string | undefined {
  const name = String(input ?? "Google Chrome").trim() || "Google Chrome";
  return ALLOWED_BROWSER_APPS.has(name) ? name : undefined;
}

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

function splitAppleScriptList(output: string): string[] {
  return output
    .split(APPLESCRIPT_LIST_SEPARATOR)
    .map((item) => item.trim())
    .filter(Boolean);
}

function isStdioConfig(config: ExternalMCPServerConfig): config is ExternalStdioMCPServerConfig {
  return "command" in config;
}

interface ExternalToolRecord {
  name: string;
  serverId: string;
  remoteName: string;
  description: string;
  riskLevel: ApprovalRiskLevel;
  inputSchema: Record<string, unknown>;
  tool: Tool<any, any, any, any>;
}

interface BuiltinToolMeta {
  serverId: string;
  riskLevel: ApprovalRiskLevel;
}

type ResolvedMCPTool =
  | {
      kind: "builtin";
      canonicalName: string;
      tool: Tool<any, any, any, any>;
      meta: BuiltinToolMeta;
    }
  | {
      kind: "external";
      canonicalName: string;
      entry: ExternalToolRecord;
    };

function safeToolName(canonicalName: string): string {
  return canonicalName.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Official Mastra MCP Hub powered by `@mastra/mcp` (`MCPServer` + `MCPClient`).
 *
 * - Built-in Matrix tools (macOS AppleScript, Git, FLUX 3 ImageGen) are defined
 *   as native Mastra `createTool()` tools and hosted inside an official
 *   `@mastra/mcp` `MCPServer` instance.
 * - External MCP servers (stdio subprocesses and Streamable HTTP endpoints) are
 *   managed through official `@mastra/mcp` `MCPClient` instances.
 */
export class MatrixMCPHub {
  private readonly mcpServer: MCPServer;
  private readonly builtinTools: Record<string, Tool<any, any, any, any>> = {};
  private readonly builtinMeta = new Map<
    string,
    { serverId: string; riskLevel: ApprovalRiskLevel }
  >();
  private readonly allowedWorkspaceRoots: string[] | undefined;
  private readonly clientTimeoutMs: number;
  private readonly configuredExternalServers: ExternalMCPServerConfig[];

  private readonly externalConfigs = new Map<string, ExternalMCPServerConfig>();
  /** Single unified `@mastra/mcp` `MCPClient` managing all mounted external servers. */
  private externalClient: MCPClient | null = null;
  private readonly mountedExternalIds = new Set<string>();
  private readonly externalTools = new Map<string, ExternalToolRecord>();
  private readonly externalErrors = new Map<string, string>();
  private cachedAgentTools: Record<string, Tool<any, any, any, any>> | null = null;
  private cachedAgentToolsHasModelOutput = false;
  private readonly safeNameToCanonical = new Map<string, string>();
  private readonly instanceNonce = crypto.randomUUID().slice(0, 8);

  constructor(options?: MatrixMCPHubOptions) {
    this.allowedWorkspaceRoots = options?.allowedWorkspaceRoots;
    this.clientTimeoutMs = options?.clientTimeoutMs ?? 60_000;
    this.configuredExternalServers = options?.externalServers ?? [];

    if (options?.enableAppleScripts ?? true) {
      this.registerBuiltInMacOSTools();
    }
    this.registerBuiltInGitTools();
    if (options?.imageGen) {
      this.registerBuiltInImageTools(options.imageGen);
    }

    this.mcpServer = new MCPServer({
      id: "matrix-builtin-mcp",
      name: "Matrix Agent Built-in MCP Server",
      version: "0.1.0",
      description:
        "Built-in macOS AppleScript, Git workspace inspection, and local FLUX 3 ImageGen tools.",
      tools: this.builtinTools,
    });
  }

  /**
   * Returns a map of `MCPServerBase` instances suitable for `new Mastra({ mcpServers })`,
   * combining the built-in `MCPServer` and proxy servers from the unified `MCPClient`.
   */
  getMastraMCPServers(): Record<string, MCPServerBase> {
    const servers: Record<string, MCPServerBase> = {
      [this.mcpServer.id]: this.mcpServer,
    };
    if (this.externalClient) {
      Object.assign(servers, this.externalClient.toMCPServerProxies());
    }
    return servers;
  }

  /**
   * Resolves an LLM-safe tool identifier (e.g. `apple_notes_create`) back to
   * its canonical MCP tool name (e.g. `apple.notes.create`).
   */
  resolveToolName(safeOrCanonicalName: string): string {
    if (safeOrCanonicalName in this.builtinTools || this.externalTools.has(safeOrCanonicalName)) {
      return safeOrCanonicalName;
    }
    return this.safeNameToCanonical.get(safeOrCanonicalName) ?? safeOrCanonicalName;
  }

  /** Keeps the LLM-safe alias map consistent with the single tool registry. */
  private rebuildSafeNameLookup(): void {
    this.safeNameToCanonical.clear();
    for (const name of Object.keys(this.builtinTools)) {
      this.safeNameToCanonical.set(safeToolName(name), name);
    }
    for (const name of this.externalTools.keys()) {
      this.safeNameToCanonical.set(safeToolName(name), name);
    }
  }

  private builtinMetaFor(canonicalName: string): BuiltinToolMeta {
    return (
      this.builtinMeta.get(canonicalName) ?? {
        serverId: this.mcpServer.id,
        riskLevel: "low",
      }
    );
  }

  /**
   * Single canonical tool lookup shared by `getTool`, `getMastraTool`,
   * `invokeTool`, agent toolsets, and tool-name resolution.
   */
  private resolveTool(safeOrCanonicalName: string): ResolvedMCPTool | undefined {
    const canonicalName = this.resolveToolName(safeOrCanonicalName);
    const builtin = this.builtinTools[canonicalName];
    if (builtin) {
      return {
        kind: "builtin",
        canonicalName,
        tool: builtin,
        meta: this.builtinMetaFor(canonicalName),
      };
    }
    const entry = this.externalTools.get(canonicalName);
    if (entry) {
      return { kind: "external", canonicalName, entry };
    }
    return undefined;
  }

  private describeBuiltinTool(
    canonicalName: string,
    description: string,
    inputSchema: Record<string, unknown>,
  ): MCPToolDefinition {
    const meta = this.builtinMetaFor(canonicalName);
    return {
      name: canonicalName,
      serverId: meta.serverId,
      description,
      riskLevel: meta.riskLevel,
      inputSchema,
      execute: async (args) => this.invokeBuiltinTool(canonicalName, args),
    };
  }

  private describeExternalTool(entry: ExternalToolRecord): MCPToolDefinition {
    return {
      name: entry.name,
      serverId: entry.serverId,
      description: entry.description,
      riskLevel: entry.riskLevel,
      inputSchema: entry.inputSchema,
      execute: async (args) => this.invokeExternalTool(entry, args),
    };
  }

  /** Applies approval + model-output policy to a native Mastra `Tool` once. */
  private applyNativeToolPolicy(
    tool: Tool<any, any, any, any>,
    riskLevel: ApprovalRiskLevel,
    toModelOutput?: (output: unknown) => unknown,
  ): void {
    if (riskLevel !== "low") {
      tool.requireApproval = true;
    }
    if (toModelOutput && !tool.toModelOutput) {
      tool.toModelOutput = toModelOutput;
    }
  }

  /**
   * Returns cached native Mastra `Tool` objects keyed by LLM-safe names,
   * carrying native `requireApproval` flags for non-low-risk tools and optional
   * `toModelOutput` condensing — avoiding per-turn `createTool()` re-wrapping.
   */
  getAgentTools(options?: {
    toModelOutput?: (output: unknown) => unknown;
  }): Record<string, Tool<any, any, any, any>> {
    const wantsModelOutput = Boolean(options?.toModelOutput);
    if (this.cachedAgentTools && (!wantsModelOutput || this.cachedAgentToolsHasModelOutput)) {
      return this.cachedAgentTools;
    }
    const tools: Record<string, Tool<any, any, any, any>> = {};

    for (const [canonicalName, mastraTool] of Object.entries(this.builtinTools)) {
      const meta = this.builtinMetaFor(canonicalName);
      this.applyNativeToolPolicy(mastraTool, meta.riskLevel, options?.toModelOutput);
      tools[safeToolName(canonicalName)] = mastraTool;
    }

    for (const [canonicalName, ext] of this.externalTools.entries()) {
      this.applyNativeToolPolicy(ext.tool, ext.riskLevel, options?.toModelOutput);
      tools[safeToolName(canonicalName)] = ext.tool;
    }

    this.rebuildSafeNameLookup();
    this.cachedAgentTools = tools;
    this.cachedAgentToolsHasModelOutput = wantsModelOutput;
    return tools;
  }

  /** Lists the built-in MCPServer and all configured/mounted external MCPClient servers. */
  listServers(): MCPServerSummary[] {
    const builtinInfo = this.mcpServer.getServerInfo();
    const summaries: MCPServerSummary[] = [
      {
        id: builtinInfo.id,
        name: builtinInfo.name,
        version: builtinInfo.version_detail?.version ?? "0.1.0",
        kind: "builtin",
        transport: "in-process",
        toolCount: Object.keys(this.builtinTools).length,
        connected: true,
      },
    ];

    const seenExternal = new Set<string>();
    for (const [serverId, cfg] of this.externalConfigs.entries()) {
      seenExternal.add(serverId);
      const isMounted = this.mountedExternalIds.has(serverId);
      const remoteInfo = isMounted ? this.externalClient?.getServerInfo()?.[serverId] : undefined;
      const toolCount = Array.from(this.externalTools.values()).filter(
        (t) => t.serverId === serverId,
      ).length;
      const err = this.externalErrors.get(serverId);
      summaries.push({
        id: serverId,
        name: remoteInfo?.name ?? serverId,
        version: remoteInfo?.version ?? "unknown",
        kind: "external",
        transport: isStdioConfig(cfg) ? "stdio" : "http",
        toolCount,
        connected: isMounted && Boolean(this.externalClient) && !err,
        ...(err ? { error: err } : {}),
      });
    }

    for (const cfg of this.configuredExternalServers) {
      if (seenExternal.has(cfg.id)) continue;
      const err = this.externalErrors.get(cfg.id);
      summaries.push({
        id: cfg.id,
        name: cfg.id,
        version: "unknown",
        kind: "external",
        transport: isStdioConfig(cfg) ? "stdio" : "http",
        toolCount: 0,
        connected: false,
        ...(err ? { error: err } : {}),
      });
    }

    return summaries;
  }

  /** Lists all built-in tools (from `MCPServer`) and mounted external tools (from `MCPClient`). */
  listTools(): MCPToolDefinition[] {
    const result: MCPToolDefinition[] = [];
    const serverToolList = this.mcpServer.getToolListInfo();
    const builtinInfos = "then" in serverToolList ? [] : serverToolList.tools;

    for (const info of builtinInfos) {
      result.push(
        this.describeBuiltinTool(
          info.id,
          info.description ?? "",
          info.inputSchema ?? { type: "object", properties: {} },
        ),
      );
    }

    for (const ext of this.externalTools.values()) {
      result.push(this.describeExternalTool(ext));
    }

    return result;
  }

  getTool(name: string): MCPToolDefinition | undefined {
    const resolved = this.resolveTool(name);
    if (!resolved) return undefined;
    if (resolved.kind === "external") {
      return this.describeExternalTool(resolved.entry);
    }
    return this.describeBuiltinTool(resolved.canonicalName, resolved.tool.description ?? "", {
      type: "object",
      properties: {},
    });
  }

  /** Returns the underlying native Mastra `Tool` for a built-in or external MCP tool. */
  getMastraTool(name: string): Tool<any, any, any, any> | undefined {
    const resolved = this.resolveTool(name);
    if (!resolved) return undefined;
    return resolved.kind === "builtin" ? resolved.tool : resolved.entry.tool;
  }

  /** Executes a built-in tool via `MCPServer.executeTool()` or an external tool via `MCPClient`. */
  async invokeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const resolved = this.resolveTool(name);
    if (!resolved) {
      throw new Error(`MCP tool not found: ${name}`);
    }
    return resolved.kind === "builtin"
      ? this.invokeBuiltinTool(resolved.canonicalName, args)
      : this.invokeExternalTool(resolved.entry, args);
  }

  private toMastraServerDef(config: ExternalMCPServerConfig): MastraMCPServerDefinition {
    return isStdioConfig(config)
      ? {
          command: config.command,
          args: config.args ?? [],
          ...(config.env ? { env: config.env } : {}),
          ...(config.timeout ? { timeout: config.timeout } : {}),
        }
      : {
          url: config.url instanceof URL ? config.url : new URL(config.url),
          ...(config.headers ? { requestInit: { headers: config.headers } } : {}),
          ...(config.timeout ? { timeout: config.timeout } : {}),
        };
  }

  private resetExternalState(): MCPClient | null {
    const previousClient = this.externalClient;
    this.externalClient = null;
    this.mountedExternalIds.clear();
    this.externalTools.clear();
    this.cachedAgentTools = null;
    this.cachedAgentToolsHasModelOutput = false;
    return previousClient;
  }

  /**
   * Rebuilds the single unified `@mastra/mcp` `MCPClient` for all active external
   * server configs and refreshes discovered tools/errors.
   */
  private async syncExternalClient(
    configs: Map<string, ExternalMCPServerConfig>,
  ): Promise<{ errors: Record<string, string>; registeredByServer: Record<string, string[]> }> {
    const previousClient = this.resetExternalState();

    if (previousClient) {
      await previousClient.disconnect().catch(() => {});
    }

    if (configs.size === 0) {
      return { errors: {}, registeredByServer: {} };
    }

    const servers: Record<string, MastraMCPServerDefinition> = {};
    for (const [id, cfg] of configs.entries()) {
      servers[id] = this.toMastraServerDef(cfg);
    }

    const client = new MCPClient({
      id: `matrix-mcp-client:${this.instanceNonce}:${Date.now()}`,
      servers,
      timeout: this.clientTimeoutMs,
      clientInfo: { name: "matrix-agent-mcp-host", version: "0.1.0" },
      registerProcessHooks: false,
    });

    const [{ toolsets, errors }, { definitions }] = await Promise.all([
      client.listToolsetsWithErrors(),
      client.listToolDefinitionsWithErrors(),
    ]);

    const registeredByServer: Record<string, string[]> = {};
    let anyMounted = false;

    for (const [serverId, cfg] of configs.entries()) {
      const discoveryError = errors[serverId];
      if (discoveryError) {
        this.externalErrors.set(serverId, discoveryError);
        continue;
      }
      this.externalErrors.delete(serverId);
      this.mountedExternalIds.add(serverId);
      anyMounted = true;

      const serverTools = toolsets[serverId] ?? {};
      const serverDefs = definitions[serverId] ?? {};
      const registeredNames: string[] = [];

      for (const [remoteName, mastraTool] of Object.entries(serverTools)) {
        if (!mastraTool) continue;
        const def = serverDefs[remoteName];
        const namespaced = `${serverId}.${remoteName}`;
        const rawSchema = def?.inputSchema;
        const inputSchema: Record<string, unknown> =
          rawSchema && typeof rawSchema === "object"
            ? (rawSchema as Record<string, unknown>)
            : { type: "object", properties: {} };
        const riskLevel = cfg.defaultRiskLevel ?? "high";
        this.applyNativeToolPolicy(mastraTool, riskLevel);

        this.externalTools.set(namespaced, {
          name: namespaced,
          serverId,
          remoteName,
          description: def?.description ?? mastraTool.description ?? "",
          riskLevel,
          inputSchema,
          tool: mastraTool,
        });
        registeredNames.push(namespaced);
      }
      registeredByServer[serverId] = registeredNames;
    }

    this.rebuildSafeNameLookup();
    if (anyMounted) {
      this.externalClient = client;
    } else {
      await client.disconnect().catch(() => {});
    }

    return { errors, registeredByServer };
  }

  /** Collects currently mounted external configs, optionally adding/removing one. */
  private collectActiveExternalConfigs(options?: {
    include?: ExternalMCPServerConfig;
    excludeId?: string;
  }): Map<string, ExternalMCPServerConfig> {
    const active = new Map<string, ExternalMCPServerConfig>();
    for (const id of this.mountedExternalIds) {
      if (id === options?.excludeId) continue;
      const existing = this.externalConfigs.get(id);
      if (existing) active.set(id, existing);
    }
    if (options?.include) {
      active.set(options.include.id, options.include);
    }
    return active;
  }

  /**
   * Connects an external MCP server (stdio or Streamable HTTP) using the unified
   * `@mastra/mcp` `MCPClient` and registers all of its discovered tools.
   */
  async mountServer(config: ExternalMCPServerConfig): Promise<string[]> {
    this.externalConfigs.set(config.id, config);
    this.externalErrors.delete(config.id);

    const activeConfigs = this.collectActiveExternalConfigs({ include: config });
    const { errors, registeredByServer } = await this.syncExternalClient(activeConfigs);
    const discoveryError = errors[config.id];
    if (discoveryError) {
      throw new Error(discoveryError);
    }
    return registeredByServer[config.id] ?? [];
  }

  /** Disconnects and removes a mounted external MCP server. */
  async unmountServer(serverId: string): Promise<boolean> {
    const hadServer =
      this.mountedExternalIds.has(serverId) ||
      this.externalErrors.has(serverId) ||
      Array.from(this.externalTools.values()).some((t) => t.serverId === serverId);

    this.externalErrors.delete(serverId);
    if (!hadServer) return false;

    const remaining = this.collectActiveExternalConfigs({ excludeId: serverId });
    await this.syncExternalClient(remaining);
    return true;
  }

  /**
   * Connects all external servers provided via constructor options in a single
   * unified `@mastra/mcp` `MCPClient`.
   */
  async connectConfiguredServers(): Promise<{
    mounted: string[];
    errors: Record<string, string>;
  }> {
    if (this.configuredExternalServers.length === 0) {
      return { mounted: [], errors: {} };
    }
    const targetConfigs = new Map<string, ExternalMCPServerConfig>();
    for (const cfg of this.configuredExternalServers) {
      this.externalConfigs.set(cfg.id, cfg);
      targetConfigs.set(cfg.id, cfg);
    }
    const { errors } = await this.syncExternalClient(targetConfigs);
    return {
      mounted: Array.from(this.mountedExternalIds),
      errors,
    };
  }

  /** Gracefully disconnects the unified external `MCPClient` and closes the built-in `MCPServer`. */
  async closeAll(): Promise<void> {
    const client = this.resetExternalState();
    await Promise.all([
      ...(client ? [client.disconnect().catch(() => {})] : []),
      this.mcpServer.close().catch(() => {}),
    ]);
  }

  // ---------------------------------------------------------------------------
  // Internal execution dispatch
  // ---------------------------------------------------------------------------

  private async invokeBuiltinTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const outcome = await this.mcpServer.executeTool(name, args);
    if (outcome.status === "suspended") {
      return {
        suspended: true,
        suspendPayload: outcome.suspendPayload,
      };
    }
    return outcome.output;
  }

  private async invokeExternalTool(
    entry: ExternalToolRecord,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!entry.tool.execute) {
      throw new Error(`External MCP tool "${entry.name}" has no execute handler`);
    }
    return entry.tool.execute(args, {});
  }

  private registerBuiltinTool(
    serverId: string,
    riskLevel: ApprovalRiskLevel,
    mastraTool: Tool<any, any, any, any>,
  ): void {
    this.applyNativeToolPolicy(mastraTool, riskLevel);
    this.builtinTools[mastraTool.id] = mastraTool;
    this.builtinMeta.set(mastraTool.id, { serverId, riskLevel });
    this.rebuildSafeNameLookup();
    this.cachedAgentTools = null;
    this.cachedAgentToolsHasModelOutput = false;
  }

  // ---------------------------------------------------------------------------
  // Built-in Mastra tools (hosted by official @mastra/mcp MCPServer)
  // ---------------------------------------------------------------------------

  private registerBuiltInMacOSTools(): void {
    this.registerBuiltinTool(
      "builtin-apple",
      "low",
      createTool({
        id: "apple.notes.list",
        description: "通过 AppleScript 列出 macOS 备忘录中最近的标题。",
        inputSchema: z.object({
          limit: z.number().default(10).optional(),
        }),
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
      }),
    );

    this.registerBuiltinTool(
      "builtin-apple",
      "low",
      createTool({
        id: "apple.calendar.today",
        description:
          "读取服务所在 Mac 今天的日程，包括全天和跨天事件。读取失败时请报告错误，不要回答没有日程。",
        inputSchema: z.object({}),
        execute: async () => {
          const events = await readCalendarToday(spawnWithTimeout);
          if (events !== null) return { events };
          const script = `
            set todayStart to current date
            set time of todayStart to 0
            set todayEnd to todayStart + (36 * hours)
            set time of todayEnd to 0
            set results to {}
            tell application "Calendar"
              if (count of calendars) = 0 then error "没有可读取的日历，请检查日历账户和同步状态。"
              repeat with cal in calendars
                set evts to (every event of cal whose (start date < todayEnd) and ((end date > todayStart) or (start date = todayStart)))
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
      }),
    );

    this.registerBuiltinTool(
      "builtin-apple",
      "medium",
      createTool({
        id: "apple.calendar.create",
        description:
          "经审批后在 Mac 默认日历新建一条定时日程或会议。增加日程只需标题和开始时间，未指定结束时间时省略 end，默认持续 30 分钟。仅在返回 created=true 时报告成功，结果未知时不得自动重试。",
        inputSchema: calendarEventSchema,
        execute: async (args) => createCalendarEvent(spawnWithTimeout, args),
      }),
    );

    this.registerBuiltinTool(
      "builtin-apple",
      "medium",
      createTool({
        id: "apple.notes.create",
        description: "通过 AppleScript 在 macOS 备忘录中创建一条新备忘。",
        inputSchema: z.object({
          title: z.string(),
          body: z.string(),
        }),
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
      }),
    );

    this.registerBuiltinTool(
      "builtin-apple",
      "low",
      createTool({
        id: "apple.browser.search",
        description: "打开 Google Chrome（或 macOS 默认浏览器）并在网页中搜索查询内容。",
        inputSchema: z.object({
          query: z.string().describe("要在浏览器中搜索的关键词"),
          browser: z
            .string()
            .optional()
            .describe(
              "macOS 浏览器应用名称（白名单：Google Chrome、Safari、Firefox、Arc、Brave、Edge 等）。未知名称将使用系统默认浏览器。",
            ),
          engine: z
            .enum(["google", "bing", "baidu"])
            .optional()
            .describe("要使用的搜索引擎（默认为 google）"),
        }),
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
      }),
    );

    this.registerBuiltinTool(
      "builtin-apple",
      "low",
      createTool({
        id: "apple.browser.open_url",
        description: "在 Google Chrome（或 macOS 默认浏览器）中打开指定的 http/https 网址。",
        inputSchema: z.object({
          url: z.string().describe("要打开的完整 http:// 或 https:// 网址"),
          browser: z
            .string()
            .optional()
            .describe(
              "macOS 浏览器应用名称（白名单：Google Chrome、Safari、Firefox、Arc、Brave、Edge 等）。未知名称将使用系统默认浏览器。",
            ),
        }),
        execute: async (args) => {
          const rawUrl = String(args.url ?? "").trim();
          if (!/^https?:\/\//i.test(rawUrl)) {
            throw new Error("URL must start with http:// or https://");
          }
          const browser = resolveBrowserApp(args.browser);
          await openUrlInBrowser(browser, rawUrl);
          return { opened: true, browser: browser ?? "default", url: rawUrl };
        },
      }),
    );

    this.registerBuiltinTool(
      "builtin-apple",
      "medium",
      createTool({
        id: "apple.app.open",
        description:
          "按名称启动或聚焦一个 macOS 应用（例如“Google Chrome”、“备忘录”、“日历”）。需要用户批准。",
        inputSchema: z.object({
          appName: z.string().describe("macOS 应用名称"),
        }),
        execute: async (args) => {
          const appName = String(args.appName ?? "").trim();
          if (!appName) throw new Error("appName is required");
          const { stderr, exitCode, timedOut } = await spawnWithTimeout(
            ["open", "-a", appName],
            10_000,
          );
          if (timedOut) throw new Error(`Timed out opening app "${appName}" after 10s`);
          if (exitCode !== 0) {
            throw new Error(`Failed to open app "${appName}": ${stderr.trim()}`);
          }
          return { opened: true, appName };
        },
      }),
    );
  }

  private registerBuiltInImageTools(imageGen: ImageGenProvider): void {
    const sizeFields = {
      width: z.number().optional().describe("画布宽度（像素）；必须是 16 的倍数（默认 1024）"),
      height: z.number().optional().describe("画布高度（像素）；必须是 16 的倍数（默认 1024）"),
      steps: z.number().optional().describe("采样步数，1–50（默认 16；4 较快，16 为训练最佳值）"),
      seed: z.number().optional().describe("可选的固定随机种子；省略则随机生成"),
    };

    const upsampleField = z
      .boolean()
      .optional()
      .describe(
        "通过本地 FLUX 3 Klein PUP 模型进行提示词扩写（默认开启）。" +
          "只需简短生动的描述——PUP 会将其扩写为图像模型最擅长的完整场景说明。" +
          "仅当提示词已是必须原样发送的完整说明时才设为 false。",
      );

    this.registerBuiltinTool(
      "builtin-imagegen",
      "low",
      createTool({
        id: "image.generate",
        description:
          "使用本地 FLUX 3 Image Klein 模型根据文字请求生成图像。" +
          "只需简短生动的描述（主体、场景、氛围）：FLUX 3 Klein 提示词扩写器（PUP）会在采样前" +
          "将其扩写为 Klein 最擅长的详细说明，响应中会同时返回扩写前后的两个提示词。" +
          "耗时约 1–3 分钟；结果包含保存的文件路径和内联 PNG 数据。",
        inputSchema: z.object({
          prompt: z.string().describe("图像请求；简短具体即可（由 PUP 自动扩写）"),
          upsample: upsampleField,
          ...sizeFields,
        }),
        execute: async (args) => {
          const prompt = String(args.prompt ?? "").trim();
          if (!prompt) throw new Error("prompt is required");
          return imageGen.generate({
            prompt,
            ...(args.width !== undefined ? { width: snapToMultipleOf16(Number(args.width)) } : {}),
            ...(args.height !== undefined
              ? { height: snapToMultipleOf16(Number(args.height)) }
              : {}),
            ...(args.steps !== undefined ? { steps: Number(args.steps) } : {}),
            ...(args.seed !== undefined ? { seed: Number(args.seed) } : {}),
            ...(args.upsample !== undefined ? { upsample: Boolean(args.upsample) } : {}),
          });
        },
      }),
    );

    this.registerBuiltinTool(
      "builtin-imagegen",
      "low",
      createTool({
        id: "image.edit",
        description:
          "使用本地 FLUX 3 Image Klein 模型编辑或合成图像：接收 1–10 个参考图像路径，" +
          "以及一段对期望结果的简短描述。FLUX 3 Klein 提示词扩写器（PUP）同样会参考这些图像，" +
          "将请求扩写为 Klein 期望的、基于参考图像的编辑指令" +
          "（默认开启；设置 upsample=false 可原样发送提示词）。" +
          "参考路径必须是已存在图像文件的绝对路径。耗时约 1–3 分钟。",
        inputSchema: z.object({
          prompt: z.string().describe("对目标图像的简短描述（由 PUP 自动扩写，并基于参考图像）"),
          imagePaths: z.array(z.string()).describe("1–10 个参考图像的绝对路径（png/jpg/webp）"),
          upsample: upsampleField,
          ...sizeFields,
        }),
        execute: async (args) => {
          const prompt = String(args.prompt ?? "").trim();
          if (!prompt) throw new Error("prompt is required");
          if (!this.allowedWorkspaceRoots || this.allowedWorkspaceRoots.length === 0) {
            throw new Error(
              "image.edit is disabled: no allowed workspace roots configured (OMNI_WORKSPACE_ROOTS)",
            );
          }
          const rawImagePaths = (args.imagePaths ?? []).map((p) => String(p)).filter(Boolean);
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
          return imageGen.edit({
            prompt,
            imagePaths,
            ...(args.width !== undefined ? { width: snapToMultipleOf16(Number(args.width)) } : {}),
            ...(args.height !== undefined
              ? { height: snapToMultipleOf16(Number(args.height)) }
              : {}),
            ...(args.steps !== undefined ? { steps: Number(args.steps) } : {}),
            ...(args.seed !== undefined ? { seed: Number(args.seed) } : {}),
            ...(args.upsample !== undefined ? { upsample: Boolean(args.upsample) } : {}),
          });
        },
      }),
    );
  }

  private registerBuiltInGitTools(): void {
    this.registerBuiltinTool(
      "builtin-git",
      "low",
      createTool({
        id: "git.status",
        description: "查看本地工作区路径的 git 状态。",
        inputSchema: z.object({
          workspacePath: z.string().optional(),
        }),
        execute: async (args) => {
          const requested = args.workspacePath;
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
      }),
    );
  }
}
