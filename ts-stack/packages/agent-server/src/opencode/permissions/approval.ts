import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isSensitiveFilePath, resolveInsideRoot } from "@matrix-agent/core-infra";
import type { ApprovalRiskLevel } from "@matrix-agent/shared-types";

/**
 * Classifies an OpenCode `permission.asked` payload.
 *
 * OpenCode 2.x only asks for read-ish actions when they leave the Location /
 * worktree (`external_directory`) or touch protected files (`.env*`, `id_*`,
 * …). A "read" action string alone is therefore NOT evidence of a safe,
 * in-workspace read — the resources decide:
 * - mutating actions, `external_directory` and sensitive files → high;
 * - reads/greps/globs whose resources resolve outside the workspace → high;
 * - everything unrecognized → medium (still requires approval).
 */
export function classifyOpencodePermissionRisk(
  action: string,
  resources: string[],
  workspacePath: string,
): ApprovalRiskLevel {
  if (
    /shell|bash|exec|execute|edit|write|patch|delete|remove|generate_|subagent|skill|external_directory/i.test(
      action,
    )
  ) {
    return "high";
  }

  if (/webfetch|websearch|mcp_/i.test(action)) {
    return "medium";
  }

  if (/read|list|grep|glob|search/i.test(action)) {
    const nonEmptyResources = resources.map((r) => r.trim()).filter(Boolean);
    if (nonEmptyResources.length === 0) {
      return "medium";
    }
    for (const resource of nonEmptyResources) {
      if (isSensitiveFilePath(resource)) return "high";
      const expanded = resource.replace(/^~\/|\$HOME\/?/i, `${homedir()}/`);
      try {
        const resolved = resolveInsideRoot(workspacePath, expanded);
        let realTarget = resolved;
        try {
          realTarget = realpathSync(resolved);
        } catch {
          // Non-existent path or glob pattern; resolveInsideRoot already checked existing ancestors.
        }
        if (isSensitiveFilePath(resolved) || isSensitiveFilePath(realTarget)) {
          return "high";
        }
      } catch {
        return "high";
      }
    }
    return "low";
  }

  return "medium";
}

export interface OpenCodePermissionApproval {
  requestID: string;
  action: string;
  resources: string[];
  riskLevel: ApprovalRiskLevel;
  summary: string;
  /** Pinned to the exact workspace/action/resources, never the bare action. */
  scope: string;
}

/**
 * Converts an OpenCode permission event into the inputs for Matrix's unified
 * ApprovalGate. Returns null for malformed events without a request id.
 */
export function parseOpencodePermissionApproval(
  data: Record<string, unknown>,
  workspacePath: string,
): OpenCodePermissionApproval | null {
  const requestID = String(data.id ?? "");
  if (!requestID) return null;
  const action = String(data.action ?? "opencode.permission");
  const resources = Array.isArray(data.resources) ? data.resources.map(String) : [];
  const resourcesLabel = resources.join(", ");
  return {
    requestID,
    action,
    resources,
    riskLevel: classifyOpencodePermissionRisk(action, resources, workspacePath),
    summary: String(
      data.message ??
        `OpenCode permission: ${action}${resourcesLabel ? ` (${resourcesLabel})` : ""}`,
    ),
    scope: JSON.stringify([workspacePath, action, resourcesLabel]),
  };
}
