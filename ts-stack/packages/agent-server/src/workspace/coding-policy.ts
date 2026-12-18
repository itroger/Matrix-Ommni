import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  type CoreConfig,
  getAllowedWorkspaceRoots,
  isSensitiveFilePath,
  resolveInsideRoot,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../approval/gate.ts";

const writers = new Map<string, Promise<void>>();

export function projectRoot(config: CoreConfig, session: Session) {
  const root = resolveWorkspacePathInsideRoots(
    getAllowedWorkspaceRoots(config),
    session.workspacePath || config.OPENCODE_DEFAULT_WORKSPACE || process.cwd(),
  );
  if (!root) throw new Error("Invalid project workspace");
  return realpathSync(root);
}

export async function withProjectWrite<Result>(
  path: string,
  signal: AbortSignal | undefined,
  run: () => Promise<Result>,
) {
  const root = realpathSync(path);
  for (;;) {
    signal?.throwIfAborted();
    const conflict = [...writers].find(
      ([other]) => (root + sep).startsWith(other + sep) || (other + sep).startsWith(root + sep),
    );
    if (!conflict) break;
    if (!signal) await conflict[1];
    else
      await new Promise<void>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void conflict[1].then(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        });
      });
  }
  let release!: () => void;
  writers.set(
    root,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  try {
    return await run();
  } finally {
    writers.delete(root);
    release();
  }
}

export function checkedFile(root: string, path: string) {
  const target = resolveInsideRoot(root, path);
  const parts = relative(root, target).split(sep);
  if (
    !path.trim() ||
    isAbsolute(path) ||
    target === root ||
    isSensitiveFilePath(target) ||
    parts.some((part) => part.toLowerCase() === ".git")
  ) {
    throw new Error("Protected project path");
  }
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink() || (stat?.isFile() && stat.nlink > 1))
      throw new Error("Linked project path");
  }
  return target;
}

/**
 * Validates a directory path for listing. The workspace root itself (`.` or
 * empty) is allowed; any nested path uses the same protected-path and symlink
 * checks as `checkedFile`.
 */
export function checkedDirectory(root: string, path = ".") {
  const trimmed = path.trim();
  if (!trimmed || trimmed === ".") return resolveInsideRoot(root, ".");
  return checkedFile(root, trimmed);
}

/** Shared allowlist for native and offline workspace search results. */
export function filterWorkspaceEntries<T extends { path: string }>(
  root: string,
  entries: readonly T[],
): T[] {
  return entries.filter((entry) => {
    const path = entry.path;
    if (!path || isAbsolute(path)) return false;
    const parts = path.split(/[\\/]/);
    if (
      parts.some(
        (part) =>
          !part || part === "." || part === ".." || part.startsWith(".") || part === "node_modules",
      )
    ) {
      return false;
    }
    try {
      checkedFile(root, path);
      return true;
    } catch {
      return false;
    }
  });
}

export async function approveProjectAction(
  gate: ApprovalGate,
  sessionId: string,
  root: string,
  toolName: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  engine: "mastra" | "opencode" = "mastra",
) {
  const payload = { root, ...args };
  const { approved } = await gate.requireApproval({
    sessionId,
    engine,
    toolName,
    riskLevel: "high",
    payload,
    signal,
    summary: toolName + " " + JSON.stringify(payload).slice(0, 400),
    scope: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  });
  signal.throwIfAborted();
  if (!approved) throw new Error("Project operation declined");
}
