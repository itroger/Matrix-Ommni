import type { OmniClient } from "@matrix-agent/client-sdk";
import {
  activeStreamToTranscriptEntry,
  dedupeDiffs,
  mapPersistedMessages,
  queuedTurnsToTranscriptEntries,
} from "@matrix-agent/client-sdk";
import type { Session } from "@matrix-agent/shared-types";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { readSessionIdFromUrl, writeSessionUrl } from "../lib/session-url.ts";
import { removeCachedSession, upsertCachedSession } from "../queries/cache.ts";
import { queryKeys } from "../queries/keys.ts";
import { useSessionsQuery } from "../queries/workbench-queries.ts";
import { omniStreamControl, useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";

function resetActiveSession() {
  omniStreamControl.selectSeq += 1;
  omniStreamControl.snapshotCutoff.clear();
  const store = useOmniWorkbenchStore.getState();
  store.setTurnMode("chat");
  store.setActiveSession(null);
  store.setPendingForms([]);
  store.resetConversation();
}

export function useSessions(client: OmniClient, authSettled: boolean) {
  const queryClient = useQueryClient();
  const baseUrl = client.baseUrl;
  const sessionsQuery = useSessionsQuery(client, authSettled);
  const sessions = sessionsQuery.data ?? [];
  const activeSession = useOmniWorkbenchStore((s) => s.activeSession);
  const notify = useOmniWorkbenchStore((s) => s.notify);

  const selectSession = useCallback(
    async (sessionId: string, navigation?: "push" | "replace") => {
      const seq = ++omniStreamControl.selectSeq;
      try {
        const [{ session, messages, activeStream, queuedTurns }, forms] = await Promise.all([
          queryClient.fetchQuery({
            queryKey: queryKeys.session(baseUrl, sessionId),
            queryFn: () => client.getSession(sessionId),
            staleTime: 0,
          }),
          queryClient
            .fetchQuery({
              queryKey: queryKeys.forms(baseUrl, sessionId),
              queryFn: () => client.listForms(sessionId),
              staleTime: 0,
            })
            .catch(() => []),
        ]);
        if (seq !== omniStreamControl.selectSeq) return;

        const store = useOmniWorkbenchStore.getState();
        omniStreamControl.snapshotCutoff.clear();
        store.setTurnMode("chat");
        store.setActiveSession(session);
        upsertCachedSession(queryClient, baseUrl, session);
        store.setPendingForms(forms);
        store.setMode(session.mode);
        store.setModelTierForMode(session.mode, session.modelTier);
        if (navigation) writeSessionUrl(session.id, navigation === "replace");
        store.setWorkspacePath(session.workspacePath ?? "");

        const mapped = mapPersistedMessages(messages);
        const persistedDiffs = dedupeDiffs([...mapped].reverse().flatMap((entry) => entry.diffs));
        const activeDiffs = activeStream?.diffs ?? [];
        const availableDiffs = dedupeDiffs([...activeDiffs, ...persistedDiffs]);

        // Turns still queued behind the active one have no DB row yet: rebuild
        // their optimistic bubbles so a refresh/reconnect does not swallow the
        // user's question, and keep the workbench in its running state.
        const queuedEntries = queuedTurnsToTranscriptEntries(queuedTurns ?? [], session.mode);
        store.setPendingTurns(queuedEntries.length);

        if (activeStream && !mapped.some((m) => m.id === activeStream.messageId)) {
          const startedAtMs = Date.parse(activeStream.startedAt) || Date.now();
          omniStreamControl.metrics.startMs = startedAtMs;
          omniStreamControl.metrics.chars =
            activeStream.content.length + activeStream.reasoning.length;
          omniStreamControl.snapshotCutoff.set(
            activeStream.messageId,
            Date.parse(activeStream.updatedAt) || Date.now(),
          );
          mapped.push(activeStreamToTranscriptEntry(activeStream));
          mapped.push(...queuedEntries);
          store.setTranscript(mapped);
          store.setIsRunning(true);
        } else {
          mapped.push(...queuedEntries);
          store.setTranscript(mapped);
          store.setIsRunning(queuedEntries.length > 0);
          store.setLiveTps(0);
        }

        // Diffs from every persisted turn must remain inspectable after reload.
        store.setSessionDiffs(availableDiffs);
        store.setSelectedDiffPath(availableDiffs[0]?.filePath ?? null);
      } catch (err) {
        if (seq !== omniStreamControl.selectSeq) return;
        notify(err instanceof Error ? err.message : "Failed to load session", "error");
      }
    },
    [baseUrl, client, notify, queryClient],
  );

  useEffect(() => {
    if (!authSettled) return;

    const loadSessionFromUrl = () => {
      const sessionId = readSessionIdFromUrl();
      resetActiveSession();
      if (sessionId) void selectSession(sessionId);
    };

    // Migrate the old refresh-only session selection once per tab.
    const savedSessionId = window.sessionStorage.getItem("matrix-active-session-id");
    window.sessionStorage.removeItem("matrix-active-session-id");
    if (savedSessionId && window.location.pathname === "/") {
      void selectSession(savedSessionId, "replace");
    } else {
      loadSessionFromUrl();
    }

    window.addEventListener("popstate", loadSessionFromUrl);
    return () => {
      omniStreamControl.selectSeq += 1;
      window.removeEventListener("popstate", loadSessionFromUrl);
    };
  }, [authSettled, selectSession]);

  const startNewSession = useCallback(() => {
    resetActiveSession();
    writeSessionUrl(null);
  }, []);

  const renameMutation = useMutation({
    mutationFn: ({ sessionId, title }: { sessionId: string; title: string }) =>
      client.renameSession(sessionId, title),
    onSuccess: (updated) => {
      upsertCachedSession(queryClient, baseUrl, updated);
      const store = useOmniWorkbenchStore.getState();
      if (store.activeSession?.id === updated.id) store.setActiveSession(updated);
      notify("已重命名对话", "success");
    },
    onError: (err) => {
      notify(err instanceof Error ? err.message : "重命名失败", "error");
    },
  });

  const renameSession = useCallback(
    async (sessionId: string, rawTitle: string) => {
      const title = rawTitle.trim();
      if (!title) return;
      try {
        await renameMutation.mutateAsync({ sessionId, title });
      } catch {
        // onError already surfaced a toast.
      }
    },
    [renameMutation],
  );

  const deleteMutation = useMutation({
    mutationFn: (sessionId: string) => client.deleteSession(sessionId),
    onSuccess: (_data, sessionId) => {
      removeCachedSession(queryClient, baseUrl, sessionId);
      const store = useOmniWorkbenchStore.getState();
      if (store.activeSession?.id === sessionId || readSessionIdFromUrl() === sessionId) {
        resetActiveSession();
        writeSessionUrl(null, true);
      }
      notify("已删除对话记录", "info");
    },
    onError: (err) => {
      notify(err instanceof Error ? err.message : "删除失败", "error");
    },
  });

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await deleteMutation.mutateAsync(sessionId);
      } catch {
        // onError already surfaced a toast.
      }
    },
    [deleteMutation],
  );

  return {
    sessions,
    activeSession,
    selectSession,
    startNewSession,
    renameSession,
    deleteSession,
  };
}
