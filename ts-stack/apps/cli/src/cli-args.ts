import { readLocalAuthToken } from "@matrix-agent/shared-types/local-auth";
import path from "node:path";
import { parseArgs } from "node:util";
import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";

export interface CliOptions {
  /** Matrix Agent Hono gateway URL (default: http://127.0.0.1:3000) */
  url: string;
  /** Optional Bearer auth token */
  authToken?: string;
  /** Initial interaction mode: chat (Mastra) or code (OpenCode V2) */
  mode: InteractionMode;
  /** Initial model tier */
  modelTier: ModelTier;
  /** Workspace directory for Code Mode sessions */
  directory: string;
  /** Resume a specific session ID */
  sessionId?: string;
  /** Initial UI theme: matrix | opencode | tokyonight | catppuccin */
  theme?: string;
  /** Headless pipe mode (streams raw assistant output to stdout and exits) */
  pipe: boolean;
  /** Optional initial prompt */
  initialPrompt?: string;
  /** Files/images attached to the initial prompt (paths). */
  attachments: string[];
  showHelp: boolean;
  showVersion: boolean;
}

export const CLI_VERSION = "0.1.0";

function parseMode(val?: string): InteractionMode {
  return val?.toLowerCase() === "code" ? "code" : "chat";
}

function parseTier(val?: string): ModelTier {
  const v = val?.toLowerCase();
  if (v === "local" || v === "cloud-fast" || v === "cloud-reasoning") {
    return v;
  }
  return "local";
}

/**
 * CLI token resolution: an explicit env token wins, otherwise read the token
 * the agent server persists in the macOS Keychain.
 */
function resolveLocalAuthToken(): string | undefined {
  const envToken = process.env.OMNI_AUTH_TOKEN?.trim();
  if (envToken) return envToken;
  return readLocalAuthToken() ?? undefined;
}

/**
 * `node:util` `parseArgs` only supports one short alias per option and has no
 * notion of alias flags, so normalize the few legacy spellings before parsing.
 */
function normalizeArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (const arg of argv) {
    if (arg === "-C") {
      out.push("--dir");
    } else if (arg === "--directory") {
      out.push("--dir");
    } else if (arg.startsWith("--directory=")) {
      out.push(`--dir=${arg.slice("--directory=".length)}`);
    } else if (arg === "--print") {
      out.push("--pipe");
    } else {
      out.push(arg);
    }
  }
  return out;
}

export function parseCliArgs(argv: string[] = process.argv.slice(2)): CliOptions {
  const options: CliOptions = {
    url: process.env.OMNI_SERVER_URL || "http://127.0.0.1:3000",
    authToken: resolveLocalAuthToken(),
    mode: "chat",
    modelTier: "local",
    directory: process.cwd(),
    theme: process.env.OMNI_THEME || undefined,
    pipe: false,
    attachments: [],
    showHelp: false,
    showVersion: false,
  };

  const { values, positionals } = parseArgs({
    args: normalizeArgs(argv),
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      url: { type: "string", short: "u" },
      token: { type: "string" },
      mode: { type: "string", short: "m" },
      code: { type: "boolean" },
      chat: { type: "boolean" },
      tier: { type: "string" },
      dir: { type: "string", short: "d" },
      session: { type: "string", short: "s" },
      theme: { type: "string", short: "t" },
      pipe: { type: "boolean", short: "p" },
      attach: { type: "string", short: "a", multiple: true },
    },
  }) as {
    values: Record<string, string | boolean | string[] | undefined>;
    positionals: string[];
  };

  const stringValue = (key: string): string | undefined => {
    const value = values[key];
    return typeof value === "string" ? value : undefined;
  };
  const booleanValue = (key: string): boolean => values[key] === true;

  options.showHelp = booleanValue("help");
  options.showVersion = booleanValue("version");
  options.url = stringValue("url") ?? options.url;
  options.authToken = stringValue("token") ?? options.authToken;
  options.mode = booleanValue("code")
    ? "code"
    : booleanValue("chat")
      ? "chat"
      : parseMode(stringValue("mode"));
  options.modelTier = parseTier(stringValue("tier"));
  const dir = stringValue("dir");
  if (dir) options.directory = path.resolve(dir);
  options.sessionId = stringValue("session");
  options.theme = stringValue("theme") ?? options.theme;
  options.pipe = booleanValue("pipe");
  const attachments = values.attach;
  if (Array.isArray(attachments)) {
    options.attachments = attachments.map((file) => path.resolve(file));
  }

  if (positionals.length > 0) {
    options.initialPrompt = positionals.join(" ");
  }

  return options;
}

export function printHelp(): void {
  console.log(
    `
Matrix Agent CLI v${CLI_VERSION} — OpenTUI (SolidJS) Dual-Mode Terminal Client

Usage:
  matrix-agent [options] [prompt...]

Options:
  -u, --url <url>           agent-server URL (default: http://127.0.0.1:3000, env: OMNI_SERVER_URL)
      --token <token>       Bearer auth token (env: OMNI_AUTH_TOKEN)
  -m, --mode <chat|code>    Initial mode: chat or code
      --code / --chat       Shorthand for --mode code / --mode chat
      --tier <tier>         Model tier: local | cloud-fast | cloud-reasoning
  -C, --dir <path>          Workspace directory for Code Mode (default: cwd)
  -s, --session <id>        Resume an existing session ID
  -t, --theme <name>        Color theme: matrix | opencode | tokyonight | catppuccin
  -p, --pipe                Headless pipe mode (stream response to stdout and exit)
  -a, --attach <path>       Attach a file/image to the initial prompt (repeatable)
  -h, --help                Show this help message
  -v, --version             Show version number

Keybindings (Fullscreen OpenTUI):
  Tab                       Switch mode seamlessly (Chat <-> Code)
  Ctrl+P                    Open global Command Palette
  Ctrl+K                    Switch Model Tier (local MLX / DeepSeek)
  Ctrl+S                    Switch / browse sessions
  Ctrl+B                    Toggle right context sidebar
  Ctrl+O                    Expand / collapse tool & diff details
  Ctrl+X <key>              Leader: n (new), l (sessions), m (tier), b (sidebar),
                            t (theme), h (home), i (status), q (quit)
  Enter / Shift+Enter       Send prompt / insert newline
  Esc                       Close dialog or deny active approval
`.trim(),
  );
}
