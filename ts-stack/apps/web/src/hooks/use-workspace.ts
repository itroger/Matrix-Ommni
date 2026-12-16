import type { OmniClient } from "@matrix-agent/client-sdk";
import type { CodeDiffPayload, WorkspaceListResponse } from "@matrix-agent/shared-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { upsertCachedSession } from "../queries/cache.ts";
import { useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";

export function useWorkspace(client: OmniClient) {
  const queryClient = useQueryClient();
  const baseUrl = client.baseUrl;
  const workspacePath = useOmniWorkbenchStore((s) => s.workspacePath);
  const sessionDiffs = useOmniWorkbenchStore((s) => s.sessionDiffs);
  const selectedDiffPath = useOmniWorkbenchStore((s) => s.selectedDiffPath);
  const notify = useOmniWorkbenchStore((s) => s.notify);

  const selectWorkspaceMutation = useMutation({
    mutationFn: async (nextPath: string) => {
      const cleaned = nextPath.trim();
      if (!cleaned) return null;
      const store = useOmniWorkbenchStore.getState();
      if (store.turnMode !== "code") return null;
      const current = store.activeSession;
      let finalPath = cleaned;
      let updated = null;
      if (current) {
        updated = await client.updateSessionWorkspace(current.id, cleaned);
        finalPath = updated.workspacePath ?? cleaned;
      }
      return { cleaned, finalPath, updated };
    },
    onSuccess: (result) => {
      if (!result) return;
      const { cleaned, finalPath, updated } = result;
      if (updated) {
        upsertCachedSession(queryClient, baseUrl, updated);
        const after = useOmniWorkbenchStore.getState();
        after.setActiveSession(updated);
        after.setWorkspacePath(finalPath);
      } else {
        useOmniWorkbenchStore.getState().setWorkspacePath(cleaned);
      }
      window.localStorage.setItem("matrix-code-workspace", finalPath);
      const folderName = cleaned.split("/").filter(Boolean).pop() ?? cleaned;
      notify(`已切换项目目录：${folderName}`, "success");
    },
    onError: (err) => {
      notify(err instanceof Error ? err.message : "切换项目目录失败", "error");
    },
  });

  const selectWorkspace = useCallback(
    async (nextPath: string) => {
      try {
        await selectWorkspaceMutation.mutateAsync(nextPath);
      } catch {
        // onError already surfaced a toast.
      }
    },
    [selectWorkspaceMutation],
  );

  const listWorkspaces = useCallback(
    (dir?: string): Promise<WorkspaceListResponse> => client.listWorkspaces(dir),
    [client],
  );

  const pickWorkspaceMutation = useMutation({
    mutationFn: () => client.pickWorkspaceFolder(),
  });

  const pickWorkspaceFolder = useCallback(
    () => pickWorkspaceMutation.mutateAsync(),
    [pickWorkspaceMutation],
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
