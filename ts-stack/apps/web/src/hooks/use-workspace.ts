"use client";

import type { OmniClient } from "@matrix-agent/client-sdk";
import type { WorkspaceListResponse } from "@matrix-agent/shared-types";
import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import { useCallback } from "react";
import { useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";

export function useWorkspace(client: OmniClient) {
  const workspacePath = useOmniWorkbenchStore((s) => s.workspacePath);
  const sessionDiffs = useOmniWorkbenchStore((s) => s.sessionDiffs);
  const selectedDiffPath = useOmniWorkbenchStore((s) => s.selectedDiffPath);
  const notify = useOmniWorkbenchStore((s) => s.notify);

  const selectWorkspace = useCallback(
    async (nextPath: string) => {
      const cleaned = nextPath.trim();
      if (!cleaned) return;
      try {
        const store = useOmniWorkbenchStore.getState();
        if (store.turnMode !== "code") return;
        const current = store.activeSession;
        if (current) {
          const updated = await client.updateSessionWorkspace(current.id, cleaned);
          const after = useOmniWorkbenchStore.getState();
          after.setActiveSession(updated);
          after.setSessions(after.sessions.map((s) => (s.id === updated.id ? updated : s)));
          const finalPath = updated.workspacePath ?? cleaned;
          after.setWorkspacePath(finalPath);
          window.localStorage.setItem("matrix-code-workspace", finalPath);
        } else {
          store.setWorkspacePath(cleaned);
          window.localStorage.setItem("matrix-code-workspace", cleaned);
        }
        const folderName = cleaned.split("/").filter(Boolean).pop() ?? cleaned;
        notify(`已切换项目目录：${folderName}`, "success");
      } catch (err) {
        notify(err instanceof Error ? err.message : "切换项目目录失败", "error");
      }
    },
    [client, notify],
  );

  const listWorkspaces = useCallback(
    (dir?: string): Promise<WorkspaceListResponse> => client.listWorkspaces(dir),
    [client],
  );

  const pickWorkspaceFolder = useCallback(
    () => client.pickWorkspaceFolder(),
    [client],
  );

  const inspectDiff = useCallback((diff: CodeDiffPayload) => {
    const store = useOmniWorkbenchStore.getState();
    store.prependSessionDiff(diff);
    store.setSelectedDiffPath(diff.filePath);
  }, []);

  return {
    workspacePath,
    sessionDiffs,
    selectedDiffPath,
    selectWorkspace,
    listWorkspaces,
    pickWorkspaceFolder,
    inspectDiff,
  };
}
