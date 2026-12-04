import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { CoreConfig } from "../config.ts";
import { assertPathInsideRoots } from "./path-guard.ts";

/** Expands a leading `~` / `~/...` to the user's home directory. */
export function expandUserPath(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

/**
 * Roots a workspace path may live in. Defaults to `$HOME` when
 * OMNI_WORKSPACE_ROOTS is not configured. All entries are resolved so that
 * lexical comparisons in `assertPathInsideRoots` behave consistently.
 */
export function getAllowedWorkspaceRoots(config: CoreConfig): string[] {
  return (
    config.OMNI_WORKSPACE_ROOTS.length > 0 ? config.OMNI_WORKSPACE_ROOTS : [homedir()]
  ).map((root) => resolve(expandUserPath(root)));
}

/** Non-throwing variant of `assertPathInsideRoots` (symlink escapes included). */
export function isInsideAllowedRoots(roots: string[], target: string): boolean {
  try {
    assertPathInsideRoots(roots, target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Expands and resolves a client-supplied workspace path, returning null when
 * it lies outside the allowed roots (including symlink escapes).
 */
export function resolveWorkspacePathInsideRoots(
  roots: string[],
  rawPath: string,
): string | null {
  const resolved = resolve(expandUserPath(rawPath.trim()));
  return isInsideAllowedRoots(roots, resolved) ? resolved : null;
}
