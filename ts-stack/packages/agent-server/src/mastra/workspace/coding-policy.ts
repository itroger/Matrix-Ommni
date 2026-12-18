import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  type CoreConfig,
  getAllowedWorkspaceRoots,
  isSensitiveFilePath,
  resolveInsideRoot,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { Session } from "@matrix-agent/shared-types";
import type { ApprovalGate } from "../../approval/gate.ts";

const writers = new Map<string, Promise<void>>();

/**
 * Resolves and canonicalizes a project workspace root through the same
 * allowlist and symlink checks used by session creation, file APIs and tools.
 */
export function assertProjectWorkspace(config: CoreConfig, rawPath?: string): string {
  const root = resolveWorkspacePathInsideRoots(
    getAllowedWorkspaceRoots(config),
    rawPath?.trim() || config.OPENCODE_DEFAULT_WORKSPACE || process.cwd(),
  );
  if (!root) throw new Error("Invalid project workspace");
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    throw new Error("Invalid project workspace");
  }
  if (!statSync(realRoot).isDirectory()) {
    throw new Error("Invalid project workspace");
  }
  return realRoot;
}

export function projectRoot(config: CoreConfig, session: Session) {
  return assertProjectWorkspace(config, session.workspacePath || undefined);
}

/**
 * Re-validates that an OpenCode command / skill-resume intent still targets the
 * exact canonical workspace the user approved, and that the root is still
 * inside the configured allowed workspace roots.
 *
 * Missing approval (legacy persisted intents) or any workspace/scope change is
 * rejected so an old approval can never be applied to a different workspace.
 */
export function assertApprovedOpenCodeWorkspace(
  config: CoreConfig,
  session: Session,
  approvedWorkspaceRoot: string | undefined,
): string {
  const currentRoot = projectRoot(config, session);
  const approved = approvedWorkspaceRoot?.trim();
  if (!approved) {
    throw new Error(
      "OpenCode task is missing its approved workspace root; re-approval is required before execution.",
    );
  }
  let normalizedApproved: string;
  try {
    normalizedApproved = assertProjectWorkspace(config, approved);
  } catch {
    throw new Error(
      "Approved workspace is no longer within the allowed workspace roots; re-approval is required.",
    );
  }
  if (normalizedApproved !== approved) {
    throw new Error(
      "Approved workspace changed or is no longer canonical; re-approval is required before execution.",
    );
  }
  if (normalizedApproved !== currentRoot) {
    throw new Error(
      "Session workspace changed after approval; re-approval is required before executing the queued OpenCode task.",
    );
  }
  return currentRoot;
}

function waitForWriter(promise: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      () => {
        cleanup();
        resolve();
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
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
    await waitForWriter(conflict[1], signal);
  }
  let release!: () => void;
  writers.set(
    root,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  try {
    signal?.throwIfAborted();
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
    summary: `${toolName} ${JSON.stringify(payload).slice(0, 400)}`,
    scope: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  });
  signal.throwIfAborted();
  if (!approved) throw new Error("Project operation declined");
}

export interface ApprovedProjectWriteOptions {
  gate: ApprovalGate | undefined;
  sessionId: string | undefined;
  root: string;
  toolName: string;
  args: Record<string, unknown>;
  signal: AbortSignal;
  engine?: "mastra" | "opencode";
  /** Re-validated before approval and again after acquiring the project write lock. */
  validate?: () => void;
}

/**
 * Single Matrix guard for project mutations and command execution:
 * workspace root canonicalization, path validation, ApprovalGate, and the
 * per-project write lock. Callers must not wrap the result in a second
 * approval or lock.
 */
export async function withApprovedProjectWrite<Result>(
  options: ApprovedProjectWriteOptions,
  run: () => Promise<Result>,
): Promise<Result> {
  options.signal.throwIfAborted();
  if (!options.gate) throw new Error("Approval gate unavailable");
  if (!options.sessionId) throw new Error("Session is required for project operations");
  const root = realpathSync(options.root);
  if (!statSync(root).isDirectory()) throw new Error("Invalid project workspace");
  options.validate?.();
  await approveProjectAction(
    options.gate,
    options.sessionId,
    root,
    options.toolName,
    options.args,
    options.signal,
    options.engine,
  );
  return withProjectWrite(root, options.signal, async () => {
    options.signal.throwIfAborted();
    options.validate?.();
    return run();
  });
}
