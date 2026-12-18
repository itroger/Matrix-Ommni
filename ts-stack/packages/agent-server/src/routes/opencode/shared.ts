import { resolve } from "node:path";
import {
  type CoreConfig,
  expandUserPath,
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  type MatrixPostgresStore,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";
import type { ApprovalGate } from "../../approval/gate.ts";
import type { OpenCodeV2Engine } from "../../opencode/execution/engine.ts";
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
