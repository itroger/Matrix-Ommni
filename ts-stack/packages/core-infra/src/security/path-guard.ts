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

/**
 * Returns true only for simple, read-only commands with relative paths.
 * Shell metacharacters, quotes, absolute paths, `~` and `..` are rejected so
 * the command cannot compose extra actions or escape the workspace.
 */
export function isSafeReadOnlyShellCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;

  // Reject shell composition, redirection, substitution, quoting and escaping.
  if (/[;&|<>`$(){}\[\]'"\n\r\\]/.test(trimmed)) return false;

  // Reject absolute paths, home-relative paths and `..` path segments.
  if (/(^|[\s=])(\/|~\/)/.test(trimmed)) return false;
  if (/(^|[\s/])\.\.([/\s]|$)/.test(trimmed)) return false;

  const tokens = trimmed.split(/\s+/);

  // Output flags can write files even for otherwise read-only commands.
  if (tokens.some((token) => token === "-o" || token.startsWith("--output"))) {
    return false;
  }

  const executable = tokens[0]?.toLowerCase();
  if (!executable || !SAFE_READONLY_COMMANDS.has(executable)) return false;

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
      return false;
    }
    return true;
  }

  if (executable === "git") {
    if (tokens.some((token) => token === "--ext-diff" || token === "--textconv")) {
      return false;
    }
    const subcommand = tokens[1]?.toLowerCase();
    if (subcommand === "branch") {
      return tokens.slice(2).every(
        (token) => SAFE_GIT_BRANCH_FLAGS.has(token) || token.startsWith("--format="),
      );
    }
    return subcommand !== undefined && SAFE_GIT_SUBCOMMANDS.has(subcommand);
  }

  return true;
}
