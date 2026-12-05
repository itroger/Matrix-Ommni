"use client";

import {
  type HealthStatus,
  normalizeAuthToken,
  OmniClient,
} from "@matrix-agent/client-sdk";
import type { ModelTier } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useApprovals } from "./use-approvals.ts";
import { useSessions } from "./use-sessions.ts";
import { useStream } from "./use-stream.ts";
import { useWorkspace } from "./use-workspace.ts";
import {
  clearToastTimer,
  useOmniWorkbenchStore,
} from "../state/omni-workbench-store.ts";

/**
 * Historical Web-side aliases for the shared client-sdk transcript types.
 * Kept so existing imports (e.g. TranscriptView) keep working unchanged.
 */
export type { ToolCallItem as WebToolCall } from "@matrix-agent/client-sdk";
export type { TranscriptEntry as WebTranscriptEntry } from "@matrix-agent/client-sdk";

const DEFAULT_SERVER_URL =
  process.env.NEXT_PUBLIC_OMNI_SERVER_URL?.trim() || "http://127.0.0.1:3000";

const BUILT_IN_AUTH_TOKEN = normalizeAuthToken(process.env.NEXT_PUBLIC_OMNI_AUTH_TOKEN);

/**
 * Thin facade composing the focused workbench hooks (sessions, stream,
 * approvals, workspace) on top of the shared zustand store. The returned
 * object shape is the public contract consumed by Workbench.tsx.
 */
export function useOmniWorkbench() {
  const [authToken, setAuthToken] = useState<string | undefined>(BUILT_IN_AUTH_TOKEN);
  const client = useMemo(
    () =>
      new OmniClient({
        baseUrl: DEFAULT_SERVER_URL,
        authToken,
      }),
    [authToken],
  );

  const sessionsApi = useSessions(client);
  const streamApi = useStream(client, { selectSession: sessionsApi.selectSession });
  const approvalsApi = useApprovals(client);
  const workspaceApi = useWorkspace(client);

  const mode = useOmniWorkbenchStore((s) => s.mode);
  const transcript = useOmniWorkbenchStore((s) => s.transcript);
  const health = useOmniWorkbenchStore((s) => s.health);
  const mcpTools = useOmniWorkbenchStore((s) => s.mcpTools);
  const toast = useOmniWorkbenchStore((s) => s.toast);
  const modelTierByMode = useOmniWorkbenchStore((s) => s.modelTierByMode);
  const localModelByMode = useOmniWorkbenchStore((s) => s.localModelByMode);
  const setSelectedDiffPath = useOmniWorkbenchStore((s) => s.setSelectedDiffPath);

  // The agent server generates a per-machine token on first start. When the
  // Next build did not inline one, ask the same-origin web route for it.
  useEffect(() => {
    if (BUILT_IN_AUTH_TOKEN) return;
    let cancelled = false;
    void fetch("/api/local-token")
      .then((res) => (res.ok ? (res.json() as Promise<{ token?: string | null }>) : null))
      .then((data) => {
        if (!cancelled && data?.token) setAuthToken(data.token);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    void streamApi.refreshTelemetry();
    const savedWs =
      typeof window !== "undefined" ? window.localStorage.getItem("matrix-code-workspace") : null;
    if (savedWs) {
      useOmniWorkbenchStore.getState().setWorkspacePath(savedWs);
    } else {
      void client
        .listWorkspaces()
        .then((res) => {
          if (res.defaultWorkspace) {
            useOmniWorkbenchStore.getState().setWorkspacePath(res.defaultWorkspace);
          }
        })
        .catch(() => {});
    }
    const unsub = client.subscribeEvents(null, {
      onEvent: streamApi.handleSSEEvent,
      onStateChange: (state) => useOmniWorkbenchStore.getState().setConnectionState(state),
    });
    const healthInterval = setInterval(() => {
      void client
        .getHealth()
        .then((h: HealthStatus) => useOmniWorkbenchStore.getState().setHealth(h))
        .catch(() => {});
    }, 15_000);
    // Approval requests can be missed during a long stream or disconnect; they
    // are the one event where missing it blocks the agent for minutes.
    const approvalsInterval = setInterval(() => {
      void client
        .listPendingApprovals()
        .then((approvals) => useOmniWorkbenchStore.getState().setPendingApprovals(approvals))
        .catch(() => {});
    }, 10_000);
    return () => {
      unsub();
      clearInterval(healthInterval);
      clearInterval(approvalsInterval);
      clearToastTimer();
    };
  }, [client, streamApi.handleSSEEvent, streamApi.refreshTelemetry]);

  // Restore last active session on page refresh so in-flight streams resume seamlessly
  useEffect(() => {
    if (typeof window === "undefined") return;
    const savedSessionId = window.sessionStorage.getItem("matrix-active-session-id");
    if (savedSessionId) {
      void sessionsApi.selectSession(savedSessionId);
    }
  }, [sessionsApi.selectSession]);

  const modelTier: ModelTier = modelTierByMode[mode];

  const localModels = useMemo(
    () => health?.services.mlxModels ?? [],
    [health?.services.mlxModels],
  );
  const defaultLocalModelId = useMemo(() => {
    const fast = localModels.find((m) => m.role === "fast")?.id;
    const primary = localModels.find((m) => m.role === "primary")?.id;
    return (mode === "code" ? (primary ?? fast) : (fast ?? primary)) ?? localModels[0]?.id;
  }, [localModels, mode]);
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
    transcript,
    sessionDiffs: workspaceApi.sessionDiffs,
    selectedDiffPath: workspaceApi.selectedDiffPath,
    setSelectedDiffPath,
    inspectDiff: workspaceApi.inspectDiff,
    pendingApprovals: approvalsApi.pendingApprovals,
    pendingForms: approvalsApi.pendingForms,
    isRunning: streamApi.isRunning,
    liveTps: streamApi.liveTps,
    connectionState: streamApi.connectionState,
    health,
    mcpTools,
    toast,
    refreshTelemetry: streamApi.refreshTelemetry,
    startNewSession: sessionsApi.startNewSession,
    renameSession: sessionsApi.renameSession,
    deleteSession: sessionsApi.deleteSession,
    selectSession: sessionsApi.selectSession,
    switchMode: sessionsApi.switchMode,
    sendMessage: streamApi.sendMessage,
    abortGeneration: streamApi.abortGeneration,
    recallMessage: streamApi.recallMessage,
    regenerateMessage: streamApi.regenerateMessage,
    editAndResendMessage: streamApi.editAndResendMessage,
    replyApproval: approvalsApi.replyApproval,
    replyForm: approvalsApi.replyForm,
    cancelForm: approvalsApi.cancelForm,
  };
}
