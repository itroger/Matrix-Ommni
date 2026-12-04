import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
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

const PLACEHOLDER_AUTH_TOKEN = "change-me-in-tailscale-or-local";

/**
 * CLI token resolution: an explicit env token wins, otherwise read the token
 * file the agent server generates on first start (0600, same user).
 */
function resolveLocalAuthToken(): string | undefined {
  const envToken = process.env.OMNI_AUTH_TOKEN?.trim();
  if (envToken && envToken !== PLACEHOLDER_AUTH_TOKEN) return envToken;

  try {
    const token = readFileSync(
      path.join(homedir(), "Library", "Logs", "matrix-agent", "auth-token"),
      "utf8",
    ).trim();
    return token || undefined;
  } catch {
    return undefined;
  }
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

  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "-h":
      case "--help":
        options.showHelp = true;
        break;
      case "-v":
      case "--version":
        options.showVersion = true;
        break;
      case "-u":
      case "--url":
        options.url = argv[++i] ?? options.url;
        break;
      case "--token":
        options.authToken = argv[++i];
        break;
      case "-m":
      case "--mode":
        options.mode = parseMode(argv[++i]);
        break;
      case "--code":
        options.mode = "code";
        break;
      case "--chat":
        options.mode = "chat";
        break;
      case "--tier":
        options.modelTier = parseTier(argv[++i]);
        break;
      case "-C":
      case "-d":
      case "--dir":
      case "--directory": {
        const dir = argv[++i];
        if (dir) options.directory = path.resolve(dir);
        break;
      }
      case "-s":
      case "--session":
        options.sessionId = argv[++i];
        break;
      case "-t":
      case "--theme":
        options.theme = argv[++i];
        break;
      case "-p":
      case "--pipe":
      case "--print":
        options.pipe = true;
        break;
      case "-a":
      case "--attach": {
        const file = argv[++i];
        if (file) options.attachments.push(path.resolve(file));
        break;
      }
      default:
        if (arg.startsWith("--url=")) {
          options.url = arg.slice("--url=".length);
        } else if (arg.startsWith("--token=")) {
          options.authToken = arg.slice("--token=".length);
        } else if (arg.startsWith("--mode=")) {
          options.mode = parseMode(arg.slice("--mode=".length));
        } else if (arg.startsWith("--tier=")) {
          options.modelTier = parseTier(arg.slice("--tier=".length));
        } else if (arg.startsWith("--dir=")) {
          options.directory = path.resolve(arg.slice("--dir=".length));
        } else if (arg.startsWith("--session=")) {
          options.sessionId = arg.slice("--session=".length);
        } else if (arg.startsWith("--theme=")) {
          options.theme = arg.slice("--theme=".length);
        } else if (arg.startsWith("--attach=")) {
          options.attachments.push(path.resolve(arg.slice("--attach=".length)));
        } else if (!arg.startsWith("-")) {
          positional.push(arg);
        }
        break;
    }
  }

  if (positional.length > 0) {
    options.initialPrompt = positional.join(" ");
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
      --tier <tier>         Model tier: auto | local | cloud-fast | cloud-reasoning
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
  Ctrl+K                    Switch Model Tier (auto / local MLX / DeepSeek / Claude)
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
