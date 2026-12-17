import { resolve } from "node:path";
import {
  type CoreConfig,
  expandUserPath,
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  type MatrixPostgresStore,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import {
  isCommandNotFoundError,
  isConflictError,
  isFileNotFoundError,
  isForbiddenError,
  isFormNotFoundError,
  isInvalidRequestError,
  isLocationNotFoundError,
  isServiceUnavailableError,
  isSessionNotFoundError,
  isSkillNotFoundError,
  isUnauthorizedError,
} from "@opencode/client";
import type { ApprovalGate } from "../../approval/gate.ts";
import type { OpenCodeV2Engine } from "../../engines/opencode-engine.ts";
import type { SessionTurnQueue } from "../../turns/turn-queue.ts";

export interface OpenCodeRoutesDeps {
  config: CoreConfig;
  store: MatrixPostgresStore;
  opencodeEngine: OpenCodeV2Engine;
  turns: SessionTurnQueue;
  /** Required for controlled workspace writes (`opencode/fs/write`). */
  approvalGate?: ApprovalGate;
}

export interface OpenCodeRouteContext {
  config: CoreConfig;
  store: MatrixPostgresStore;
  opencodeEngine: OpenCodeV2Engine;
  turns: SessionTurnQueue;
  approvalGate?: ApprovalGate;
  defaultWorkspace: string;
  resolveWorkspace: (rawWorkspace?: string) => { ok: true; workspace?: string } | { ok: false };
}

export function createOpenCodeRouteContext(deps: OpenCodeRoutesDeps): OpenCodeRouteContext {
  const allowedRoots = getAllowedWorkspaceRoots(deps.config);
  const configuredDefaultWorkspace = resolve(
    expandUserPath(deps.config.OPENCODE_DEFAULT_WORKSPACE),
  );
  const defaultWorkspace = isInsideAllowedRoots(allowedRoots, configuredDefaultWorkspace)
    ? configuredDefaultWorkspace
    : allowedRoots[0]!;

  const resolveWorkspace = (
    rawWorkspace?: string,
  ): { ok: true; workspace?: string } | { ok: false } => {
    const trimmed = rawWorkspace?.trim();
    if (!trimmed) return { ok: true, workspace: undefined };
    const resolved = resolveWorkspacePathInsideRoots(allowedRoots, trimmed);
    if (!resolved) return { ok: false };
    return { ok: true, workspace: resolved };
  };

  return {
    config: deps.config,
    store: deps.store,
    opencodeEngine: deps.opencodeEngine,
    turns: deps.turns,
    approvalGate: deps.approvalGate,
    defaultWorkspace,
    resolveWorkspace,
  };
}

export function isSafeRelativeSkillPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 4096) return false;
  if (trimmed.includes("\0")) return false;
  if (/^([\\/]|~\/|[a-zA-Z]:[\\/])/.test(trimmed)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(trimmed)) return false;
  return true;
}

export function classifyOpenCodeErrorStatus(err: unknown): 400 | 403 | 404 | 409 | 502 | 503 {
  if (err && typeof err === "object") {
    const status = (err as { status?: unknown }).status;
    if (status === 400) return 400;
    if (status === 403) return 403;
    if (status === 404) return 404;
    if (status === 409) return 409;
    if (status === 503) return 503;
  }
  if (isInvalidRequestError(err)) return 400;
  if (isForbiddenError(err) || isUnauthorizedError(err)) return 403;
  if (
    isCommandNotFoundError(err) ||
    isFileNotFoundError(err) ||
    isFormNotFoundError(err) ||
    isLocationNotFoundError(err) ||
    isSessionNotFoundError(err) ||
    isSkillNotFoundError(err)
  ) {
    return 404;
  }
  if (isConflictError(err)) return 409;
  if (isServiceUnavailableError(err)) return 503;
  if (err && typeof err === "object") {
    const tag = String(
      (err as { _tag?: unknown; name?: unknown })._tag ??
        (err as { _tag?: unknown; name?: unknown }).name ??
        "",
    );
    if (/NotFound/i.test(tag)) return 404;
    if (/Conflict/i.test(tag)) return 409;
    if (/ServiceUnavailable/i.test(tag)) return 503;
    if (/Forbidden|Unauthorized/i.test(tag)) return 403;
    if (/InvalidRequest/i.test(tag)) return 400;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) return 404;
  if (/unavailable|ECONNREFUSED/i.test(msg)) return 503;
  if (/forbidden|permission denied|unauthorized/i.test(msg)) return 403;
  if (/invalid request/i.test(msg)) return 400;
  return 502;
}
