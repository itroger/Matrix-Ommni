import { existsSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

/**
 * Read-only commands that are safe to execute without an explicit approval.
 * Anything outside this allowlist (or containing shell composition / absolute
 * paths / parent traversal) must go through the ApprovalGate.
 */
const SAFE_READONLY_COMMANDS = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "rg",
  "grep",
  "git",
]);

const SAFE_GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
]);

const SAFE_GIT_BRANCH_FLAGS = new Set([
  "-a",
  "-r",
  "-v",
  "-vv",
  "--list",
  "--show-current",
  "--merged",
  "--no-merged",
]);

/** Git subcommands that accept `--no-ext-diff` / `--no-textconv`. */
const GIT_DIFF_SUBCOMMANDS = new Set(["diff", "log", "show"]);

/**
 * Files whose contents are treated as secrets even when they live inside the
 * workspace. Reading them always requires explicit approval.
 */
const SENSITIVE_FILE_PATTERNS: RegExp[] = [
  /^\.env(\..*)?$/i, // .env, .env.local, .env.production
  /\.pem$/i, // TLS / SSH PEM material
  /\.key$/i, // private keys (server.key, *.key)
  /\.p12$/i, // PKCS#12 bundles
  /\.pfx$/i, // PFX bundles
  /^id_[^/\\]*$/i, // id_rsa, id_ed25519, id_ecdsa…
  /^\.npmrc(\..*)?$/i, // npm tokens (_authToken)
  /^\.netrc$/i, // netrc credentials
  /^credentials$/i, // ~/.aws/credentials & friends
  /^opencode\.json$/i, // ~/.config/opencode/opencode.json (provider API keys)
];

/**
 * Path suffixes (compared case-insensitively against `/`-normalized paths)
 * of well-known credential stores whose basenames are too generic to match
 * a filename pattern (e.g. `~/.kube/config`, `~/.docker/config.json`).
 */
const SENSITIVE_PATH_SUFFIXES: string[] = [
  ".aws/credentials",
  ".kube/config",
  ".config/opencode/opencode.json",
  ".docker/config.json",
];

/**
 * Environment applied to every auto-approved read-only invocation.
 * `GIT_CONFIG_NOSYSTEM=1` keeps `/etc/gitconfig` from injecting diff drivers,
 * pagers or fsmonitor commands into an otherwise "read-only" command.
 */
const SAFE_READONLY_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
};

export interface SafeReadOnlyOptions {
  /** Active workspace. Required for any command that mentions a path. */
  root?: string;
}

export interface SafeReadOnlyInvocation {
  /** Hardened argv. Execute this, never the original command string. */
  argv: string[];
  env: Record<string, string>;
}

function withTrailingSeparator(path: string): string {
  return path.endsWith(sep) ? path : `${path}${sep}`;
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Lexically checks whether `target` is inside `root` (including `root` itself). */
export function isPathInsideRoot(root: string, target: string): boolean {
  const rootAbs = resolve(root);
  const targetAbs = resolve(target);
  return targetAbs === rootAbs || targetAbs.startsWith(withTrailingSeparator(rootAbs));
}

/**
 * Resolves a model/tool-provided path against the active workspace and rejects:
 * - absolute paths outside the workspace
 * - `..` traversal outside the workspace
 * - symlinks whose real path escapes the workspace
 */
export function resolveInsideRoot(root: string, requestedPath: string): string {
  const rootAbs = resolve(root);
  const targetAbs = resolve(rootAbs, requestedPath);

  if (!isPathInsideRoot(rootAbs, targetAbs)) {
    throw new Error(`Path escapes the active workspace: ${requestedPath}`);
  }

  // Resolve the target, or its nearest existing ancestor, so symlinks cannot
  // redirect reads/writes outside the workspace.
  const realRoot = safeRealpath(rootAbs);
  let probe = targetAbs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  const realProbe = safeRealpath(probe);
  const projected =
    probe === targetAbs ? realProbe : resolve(realProbe, relative(probe, targetAbs));

  if (!isPathInsideRoot(realRoot, projected)) {
    throw new Error(`Path escapes the active workspace via symlink: ${requestedPath}`);
  }

  return targetAbs;
}

/** Validates that an existing (or to-be-created) path's real target is inside one of `roots`. */
export function assertPathInsideRoots(roots: string[], targetPath: string): string {
  const targetAbs = resolve(targetPath);
  let probe = targetAbs;
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  const realProbe = safeRealpath(probe);
  const realTarget =
    probe === targetAbs ? realProbe : resolve(realProbe, relative(probe, targetAbs));

  const inside = roots.some((root) => {
    const realRoot = safeRealpath(resolve(root));
    return isPathInsideRoot(realRoot, realTarget);
  });

  if (!inside) {
    throw new Error(`Path is outside allowed roots: ${targetAbs}`);
  }
  return targetAbs;
}

/** True when a path looks like a secret and therefore always needs approval. */
export function isSensitiveFilePath(path: string): boolean {
  const base = path.split(/[\\/]/).pop() ?? path;
  if (SENSITIVE_FILE_PATTERNS.some((pattern) => pattern.test(base))) return true;
  const normalized = path.split(/[\\/]/).join("/").toLowerCase();
  return SENSITIVE_PATH_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

/** Strips a `rev:path` prefix so `git show HEAD:.env` is still caught. */
function gitPathPart(token: string): string {
  const colon = token.indexOf(":");
  return colon > 0 ? token.slice(colon + 1) : token;
}

/**
 * Validates every path-like positional token:
 * - sensitive files (`.env*`, `*.pem`, `*.key`, `id_*`, `~/.aws/credentials`,
 *   `~/.config/opencode/opencode.json`, …) always require approval;
 * - symlinks are resolved through `resolveInsideRoot` so they cannot escape;
 * - fails closed when a path is present but no workspace root is supplied.
 */
const SAFE_NON_PATH_VALUE_FLAGS = new Set([
  "--pretty",
  "--format",
  "--color",
  "--abbrev",
  "--sort",
  "--date",
  "--max-count",
  "--context",
  "--before-context",
  "--after-context",
]);

function isCandidatePathSafe(
  executable: string,
  rawCandidate: string,
  root: string | undefined,
): boolean {
  const candidate = executable === "git" ? gitPathPart(rawCandidate) : rawCandidate;
  if (!candidate) return true;

  if (/(^|\/)\.\.(\/|$)/.test(candidate)) return false;
  if (/^(\/|~\/)/.test(candidate)) return false;
  if (isSensitiveFilePath(candidate)) return false;
  if (!root) return false;

  try {
    const resolved = resolveInsideRoot(root, candidate);
    // Also inspect the real target so a symlink inside the workspace cannot
    // point at `.env` / `id_*` and bypass the basename check above.
    if (isSensitiveFilePath(resolved) || isSensitiveFilePath(safeRealpath(resolved))) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function pathArgumentsAreSafe(
  executable: string,
  tokens: string[],
  root: string | undefined,
): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.startsWith("-")) {
      const eqIndex = token.indexOf("=");
      if (eqIndex > 0) {
        const flagName = token.slice(0, eqIndex);
        const flagValue = token.slice(eqIndex + 1);
        if (!flagValue) continue;
        if (SAFE_NON_PATH_VALUE_FLAGS.has(flagName)) {
          if (
            /(^|\/)\.\.(\/|$)/.test(flagValue) ||
            /^(\/|~\/)/.test(flagValue) ||
            isSensitiveFilePath(flagValue)
          ) {
            return false;
          }
          continue;
        }
        if (!isCandidatePathSafe(executable, flagValue, root)) {
          return false;
        }
      }
      continue;
    }
    // The first git positional is the subcommand, not a path.
    if (executable === "git" && index === 1) continue;

    if (!isCandidatePathSafe(executable, token, root)) {
      return false;
    }
  }
  return true;
}

/**
 * Plans a simple, read-only command. Shell metacharacters, quotes, absolute
 * paths, `~` and `..` are rejected so the command cannot compose extra actions
 * or escape the workspace. Path arguments are additionally checked for symlink
 * escapes and sensitive files.
 */
function planSafeReadOnlyCommand(
  command: string,
  options: SafeReadOnlyOptions,
): SafeReadOnlyInvocation | null {
  const trimmed = command.trim();
  if (!trimmed) return null;

  // Reject shell composition, redirection, substitution, quoting and escaping.
  if (/[;&|<>`$(){}\[\]'"\n\r\\]/.test(trimmed)) return null;

  // Reject absolute paths, home-relative paths and `..` path segments.
  if (/(^|[\s=])(\/|~\/)/.test(trimmed)) return null;
  if (/(^|[\s/=])\.\.([/\s]|$)/.test(trimmed)) return null;

  const tokens = trimmed.split(/\s+/);

  // Output flags can write files even for otherwise read-only commands.
  if (tokens.some((token) => token === "-o" || token.startsWith("--output"))) {
    return null;
  }

  const executable = tokens[0]?.toLowerCase();
  if (!executable || !SAFE_READONLY_COMMANDS.has(executable)) return null;

  if (executable === "rg") {
    // ripgrep `--pre` flags execute an arbitrary helper process.
    if (
      tokens.some(
        (token) =>
          token === "--pre" ||
          token.startsWith("--pre=") ||
          token === "--pre-glob" ||
          token.startsWith("--pre-glob="),
      )
    ) {
      return null;
    }
  }

  if (executable === "git") {
    if (tokens.some((token) => token === "--ext-diff" || token === "--textconv")) {
      return null;
    }
    const subcommand = tokens[1]?.toLowerCase();
    if (subcommand === "branch") {
      if (
        !tokens
          .slice(2)
          .every((token) => SAFE_GIT_BRANCH_FLAGS.has(token) || token.startsWith("--format="))
      ) {
        return null;
      }
    } else if (subcommand === undefined || !SAFE_GIT_SUBCOMMANDS.has(subcommand)) {
      return null;
    }
  }

  if (!pathArgumentsAreSafe(executable, tokens, options.root)) return null;

  if (executable !== "git") {
    return { argv: tokens, env: { ...SAFE_READONLY_ENV } };
  }

  const subcommand = tokens[1]!;
  const rest = tokens.slice(2);
  const lower = subcommand.toLowerCase();
  const argv = [
    "git",
    "--no-pager",
    "-c",
    "core.pager=cat",
    "-c",
    "diff.external=",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
  ];

  // Diff-producing read-only subcommands must not run repo-configured external
  // diff or textconv drivers.
  if (GIT_DIFF_SUBCOMMANDS.has(lower)) {
    argv.push(subcommand, "--no-ext-diff", "--no-textconv", ...rest);
  } else {
    argv.push(subcommand, ...rest);
  }

  return { argv, env: { ...SAFE_READONLY_ENV } };
}

/**
 * Returns true only for simple, read-only commands with relative paths.
 * Callers that auto-approve must execute `buildSafeReadOnlyInvocation()`
 * instead of the original string.
 */
export function isSafeReadOnlyShellCommand(
  command: string,
  options: SafeReadOnlyOptions = {},
): boolean {
  return planSafeReadOnlyCommand(command, options) !== null;
}

/**
 * Builds the hardened invocation for an auto-approved read-only command.
 * Returns null when the command is not eligible and must go through approval.
 * Callers must execute `argv` with `env`; executing the original string would
 * re-introduce the git external-diff / pager escape.
 */
export function buildSafeReadOnlyInvocation(
  command: string,
  options: SafeReadOnlyOptions = {},
): SafeReadOnlyInvocation | null {
  return planSafeReadOnlyCommand(command, options);
}
