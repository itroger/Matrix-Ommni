import { OmniClient } from "@matrix-agent/client-sdk";
import type { ModelTier, OmniHealthStatus } from "@matrix-agent/shared-types";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo } from "react";
import { queryKeys } from "../queries/keys.ts";
import {
  useHealthQuery,
  useLocalTokenQuery,
  useTelemetryQueries,
} from "../queries/workbench-queries.ts";
import { clearToastTimer, useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";
import { useApprovals } from "./use-approvals.ts";
import { useSessions } from "./use-sessions.ts";
import { useStream } from "./use-stream.ts";
import { useWorkspace } from "./use-workspace.ts";

const DEFAULT_SERVER_URL = import.meta.env.VITE_OMNI_SERVER_URL?.trim() || "http://127.0.0.1:8080";

/**
 * Thin facade composing the focused workbench hooks (sessions, stream,
 * approvals, workspace) on top of the shared zustand UI store and TanStack
 * Query server cache. The returned object shape is the public contract
 * consumed by Workbench.tsx.
 */
export function useOmniWorkbench() {
  const queryClient = useQueryClient();
  const localTokenQuery = useLocalTokenQuery();
  // False until the /api/local-token probe has settled (token, no token, or
  // failure). All network initialization is gated on this flag so the app
  // never fires requests (and triggers a wall of 401 toasts) before the
  // per-machine token is available.
  const authSettled = !localTokenQuery.isPending;
  const authToken = localTokenQuery.data?.token ?? undefined;
  const client = useMemo(
    () =>
      new OmniClient({
        baseUrl: DEFAULT_SERVER_URL,
        authToken,
      }),
    [authToken],
  );
  const baseUrl = client.baseUrl;

  const sessionsApi = useSessions(client, authSettled);
  const streamApi = useStream(client, { selectSession: sessionsApi.selectSession });
  const approvalsApi = useApprovals(client, authSettled);
  const workspaceApi = useWorkspace(client);

  const mode = useOmniWorkbenchStore((s) => s.mode);
  const workspacePath = useOmniWorkbenchStore((s) => s.workspacePath);
  // NOTE: `transcript` / `liveTps` / `isRunning` are intentionally NOT
  // subscribed here. This hook is consumed at the Workbench root; subscribing
  // to per-token stream state here would re-render the entire workbench
  // (sidebar, header, diff inspector, every message row) on every SSE delta.
  // High-frequency stream state is subscribed inside ConversationStage /
  // TranscriptView instead.
  const healthQuery = useHealthQuery(client, authSettled);
  const health: OmniHealthStatus | null = healthQuery.data ?? null;
  const telemetry = useTelemetryQueries(client, authSettled, mode, workspacePath);
  const mcpTools = telemetry.mcpTools.data ?? [];
  const projectCommands = telemetry.projectCommands.data ?? [];
  const projectSkills = telemetry.projectSkills.data ?? [];
  const projectReferences = telemetry.projectReferences.data ?? [];
  const chatSkills = telemetry.chatSkills.data ?? [];
  const toast = useOmniWorkbenchStore((s) => s.toast);
  const modelTierByMode = useOmniWorkbenchStore((s) => s.modelTierByMode);
  const localModelByMode = useOmniWorkbenchStore((s) => s.localModelByMode);
  const setSelectedDiffPath = useOmniWorkbenchStore((s) => s.setSelectedDiffPath);

  // Default workspace is server state; only apply it when the user has no
  // locally remembered project directory yet.
  const defaultWorkspaceQuery = useQuery({
    queryKey: queryKeys.workspaceList(baseUrl),
    queryFn: () => client.listWorkspaces(),
    enabled: authSettled,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });

  useEffect(() => {
    if (!authSettled) return;
    const store = useOmniWorkbenchStore.getState();
    const savedWs =
      typeof window !== "undefined" ? window.localStorage.getItem("matrix-code-workspace") : null;
    if (savedWs) {
      store.setWorkspacePath(savedWs);
      return;
    }
    const defaultWorkspace = defaultWorkspaceQuery.data?.defaultWorkspace;
    if (defaultWorkspace && !store.workspacePath) {
      store.setWorkspacePath(defaultWorkspace);
    }
  }, [authSettled, defaultWorkspaceQuery.data]);

  // All network initialization (SSE subscription, session restore) runs only
  // after the token probe has settled. Health, approvals, sessions, and
  // telemetry are owned by TanStack Query.
  useEffect(() => {
    if (!authSettled) return;
    const unsub = client.subscribeEvents(null, {
      onEvent: streamApi.handleSSEEvent,
      onStateChange: (state) => useOmniWorkbenchStore.getState().setConnectionState(state),
    });
    return () => {
      unsub();
      clearToastTimer();
    };
  }, [authSettled, client, streamApi.handleSSEEvent]);

  const modelTier: ModelTier = modelTierByMode[mode];

  const localModels = useMemo(() => health?.services.mlxModels ?? [], [health?.services.mlxModels]);
  const defaultLocalModelId = useMemo(() => {
    // Both chat and code boot with the default (first "primary") model;
    // "fast" is only a lighter-weight picker option.
    const primary = localModels.find((m) => m.role === "primary")?.id;
    const fast = localModels.find((m) => m.role === "fast")?.id;
    return primary ?? fast ?? localModels[0]?.id;
  }, [localModels]);
  const localModelId = localModelByMode[mode] ?? defaultLocalModelId;

  const setModelSelection = useCallback((nextTier: ModelTier, modelId?: string) => {
    const store = useOmniWorkbenchStore.getState();
    store.setModelTierForMode(store.mode, nextTier);
    if (nextTier === "local" && modelId) {
      store.setLocalModelForMode(store.mode, modelId);
    }
  }, []);

  const setModelTier = useCallback((nextTier: ModelTier) => {
    const store = useOmniWorkbenchStore.getState();
    store.setModelTierForMode(store.mode, nextTier);
  }, []);

  const refreshStreamTelemetry = streamApi.refreshTelemetry;
  const refreshTelemetry = useCallback(async () => {
    await Promise.all([
      refreshStreamTelemetry(),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceList(baseUrl) }),
    ]);
  }, [baseUrl, queryClient, refreshStreamTelemetry]);

  return {
    client,
    serverUrl: client.baseUrl,
    sessions: sessionsApi.sessions,
    activeSession: sessionsApi.activeSession,
    mode,
    workspacePath: workspaceApi.workspacePath,
    selectWorkspace: workspaceApi.selectWorkspace,
    listWorkspaces: workspaceApi.listWorkspaces,
    pickWorkspaceFolder: workspaceApi.pickWorkspaceFolder,
    modelTier,
    localModels,
    localModelId,
    setModelSelection,
    setModelTier,
    sessionDiffs: workspaceApi.sessionDiffs,
    selectedDiffPath: workspaceApi.selectedDiffPath,
    setSelectedDiffPath,
    inspectDiff: workspaceApi.inspectDiff,
    pendingApprovals: approvalsApi.pendingApprovals,
    pendingForms: approvalsApi.pendingForms,
    connectionState: streamApi.connectionState,
    health,
    mcpTools,
    projectCommands,
    projectSkills,
    projectReferences,
    chatSkills,
    toast,
    refreshTelemetry,
    startNewSession: sessionsApi.startNewSession,
    renameSession: sessionsApi.renameSession,
    deleteSession: sessionsApi.deleteSession,
    selectSession: sessionsApi.selectSession,
    sendMessage: streamApi.sendMessage,
    findProjectFiles: streamApi.findProjectFiles,
    abortGeneration: streamApi.abortGeneration,
    recallMessage: streamApi.recallMessage,
    regenerateMessage: streamApi.regenerateMessage,
    retryFailedMessage: streamApi.retryFailedMessage,
    editAndResendMessage: streamApi.editAndResendMessage,
    replyApproval: approvalsApi.replyApproval,
    replyForm: approvalsApi.replyForm,
    cancelForm: approvalsApi.cancelForm,
  };
}
