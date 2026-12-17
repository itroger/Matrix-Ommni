import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  type CoreConfig,
  expandUserPath,
  getAllowedWorkspaceRoots,
  isInsideAllowedRoots,
  resolveWorkspacePathInsideRoots,
} from "@matrix-agent/core-infra";

export interface SessionWorkspaceBoundary {
  allowedRoots: string[];
  defaultWorkspace: string;
  resolveSessionWorkspace: (rawPath: string) => string | null;
}

export function createSessionWorkspaceBoundary(config: CoreConfig): SessionWorkspaceBoundary {
  // Session workspaces must live inside the same roots as the workspace
  // browser (OMNI_WORKSPACE_ROOTS, defaulting to $HOME). Without this, a
  // client could point Code mode at arbitrary directories like / or /etc.
  const allowedRoots = getAllowedWorkspaceRoots(config);
  const configuredDefaultWorkspace = resolve(expandUserPath(config.OPENCODE_DEFAULT_WORKSPACE));
  const defaultWorkspace = isInsideAllowedRoots(allowedRoots, configuredDefaultWorkspace)
    ? configuredDefaultWorkspace
    : allowedRoots[0]!;
  return {
    allowedRoots,
    defaultWorkspace,
    resolveSessionWorkspace: (rawPath) => resolveWorkspacePathInsideRoots(allowedRoots, rawPath),
  };
}

export function directoryExists(path: string): boolean {
  return existsSync(path) && statSync(path).isDirectory();
}
