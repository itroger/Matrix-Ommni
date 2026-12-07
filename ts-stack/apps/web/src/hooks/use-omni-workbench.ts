"use client";

import { type CloudCatalogModel, type HealthStatus, OmniClient } from "@matrix-agent/client-sdk";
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

/**
 * Thin facade composing the focused workbench hooks (sessions, stream,
 * approvals, workspace) on top of the shared zustand store. The returned
 * object shape is the public contract consumed by Workbench.tsx.
 */
export function useOmniWorkbench() {
  const [authToken, setAuthToken] = useState<string | undefined>(undefined);
  // False until the /api/local-token probe has settled (token, no token, or
  // failure). All network initialization is gated on this flag so the app
  // never fires requests (and triggers a wall of 401 toasts) before the
  // per-machine token is available.
  const [authSettled, setAuthSettled] = useState(false);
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
  // NOTE: `transcript` / `liveTps` / `isRunning` are intentionally NOT
  // subscribed here. This hook is consumed at the Workbench root; subscribing
  // to per-token stream state here would re-render the entire workbench
  // (sidebar, header, diff inspector, every message row) on every SSE delta.
  // High-frequency stream state is subscribed inside ConversationStage /
  // TranscriptView instead.
  const health = useOmniWorkbenchStore((s) => s.health);
  const mcpTools = useOmniWorkbenchStore((s) => s.mcpTools);
  const toast = useOmniWorkbenchStore((s) => s.toast);
  const modelTierByMode = useOmniWorkbenchStore((s) => s.modelTierByMode);
  const localModelByMode = useOmniWorkbenchStore((s) => s.localModelByMode);
  const cloudModelByMode = useOmniWorkbenchStore((s) => s.cloudModelByMode);
  const setSelectedDiffPath = useOmniWorkbenchStore((s) => s.setSelectedDiffPath);

  // The agent server generates a per-machine token on first start and stores
  // it in the macOS Keychain. The browser bundle must never inline it
  // (NEXT_PUBLIC_* would expose it to the LAN), so fetch it from the
  // same-origin web route, which is restricted to loopback hosts.
  useEffect(() => {
    let cancelled = false;
    void fetch("/api/local-token")
      .then((res) => (res.ok ? (res.json() as Promise<{ token?: string | null }>) : null))
      .then((data) => {
        if (cancelled) return;
        if (data?.token) setAuthToken(data.token);
        // Settle even without a token so the app still connects (the agent
        // server may run auth-less); what matters is that we no longer race.
        setAuthSettled(true);
      })
      .catch(() => {
        if (!cancelled) setAuthSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // All network initialization (SSE, health/approval polling, session
  // restore) runs only after the token probe has settled.
  useEffect(() => {
    if (!authSettled) return;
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
  }, [authSettled, client, streamApi.handleSSEEvent]);

  // The MCP list must follow the active engine: Code mode reads OpenCode's
  // mcp.list (scoped to the selected workspace), Chat mode reads the Matrix
  // Chat registry. Re-fetch whenever the mode or workspace changes so the
  // Inspector tab badge and Sidebar count never go stale after a switch.
  const workspacePath = useOmniWorkbenchStore((s) => s.workspacePath);
  useEffect(() => {
    if (!authSettled) return;
    void streamApi.refreshTelemetry();
  }, [authSettled, client, mode, workspacePath, streamApi.refreshTelemetry]);

  // Restore last active session on page refresh so in-flight streams resume seamlessly
  useEffect(() => {
    if (!authSettled) return;
    if (typeof window === "undefined") return;
    const savedSessionId = window.sessionStorage.getItem("matrix-active-session-id");
    if (savedSessionId) {
      void sessionsApi.selectSession(savedSessionId);
    }
  }, [authSettled, sessionsApi.selectSession]);

  const modelTier: ModelTier = modelTierByMode[mode];

  const cloudConfigured = health?.services.cloud?.configured ?? false;

  // Full cloud chat catalog (OpenCode Go exposes the multi-vendor Zen list)
  // for the cloud model picker. Refreshed when the mode changes or when cloud
  // availability flips; failures leave the previous list in place.
  const [cloudModels, setCloudModels] = useState<CloudCatalogModel[]>([]);
  useEffect(() => {
    if (!authSettled) return;
    let cancelled = false;
    void client
      .getModels(mode)
      .then((catalog) => {
        if (!cancelled) setCloudModels(catalog.cloudModels ?? []);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [authSettled, client, mode, cloudConfigured]);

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
  // Explicit per-mode cloud model selection; undefined → provider default.
  const cloudModelId = cloudModelByMode[mode] ?? undefined;

  const setModelSelection = useCallback((nextTier: ModelTier, modelId?: string) => {
    const store = useOmniWorkbenchStore.getState();
    store.setModelTierForMode(store.mode, nextTier);
    if (nextTier === "local" && modelId) {
      store.setLocalModelForMode(store.mode, modelId);
    }
    if ((nextTier === "cloud-fast" || nextTier === "cloud-reasoning") && modelId) {
      store.setCloudModelForMode(store.mode, modelId);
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
    cloudModels,
    cloudModelId,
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
