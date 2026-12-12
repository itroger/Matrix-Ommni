"use client";

import type { OmniClient } from "@matrix-agent/client-sdk";
import {
  activeStreamToTranscriptEntry,
  dedupeDiffs,
  mapPersistedMessages,
  queuedTurnsToTranscriptEntries,
} from "@matrix-agent/client-sdk";
import type { InteractionMode, Session } from "@matrix-agent/shared-types";
import { useCallback, useEffect } from "react";
import { readSessionIdFromUrl, writeSessionUrl } from "../lib/session-url.ts";
import { omniStreamControl, useOmniWorkbenchStore } from "../state/omni-workbench-store.ts";

function resetActiveSession() {
  omniStreamControl.selectSeq += 1;
  omniStreamControl.snapshotCutoff.clear();
  const store = useOmniWorkbenchStore.getState();
  store.setActiveSession(null);
  store.setPendingForms([]);
  store.resetConversation();
}

export function useSessions(client: OmniClient, authSettled: boolean) {
  const sessions = useOmniWorkbenchStore((s) => s.sessions);
  const activeSession = useOmniWorkbenchStore((s) => s.activeSession);
  const notify = useOmniWorkbenchStore((s) => s.notify);

  const selectSession = useCallback(
    async (sessionId: string, navigation?: "push" | "replace") => {
      const seq = ++omniStreamControl.selectSeq;
      try {
        const { session, messages, activeStream, queuedTurns } = await client.getSession(sessionId);
        if (seq !== omniStreamControl.selectSeq) return;

        const store = useOmniWorkbenchStore.getState();
        omniStreamControl.snapshotCutoff.clear();
        store.setActiveSession(session);
        store.setMode(session.mode);
        store.setModelTierForMode(session.mode, session.modelTier);
        if (navigation) writeSessionUrl(session.id, navigation === "replace");
        if (session.mode === "code" && session.workspacePath) {
          store.setWorkspacePath(session.workspacePath);
        }
        void client
          .listForms(session.id)
          .then((forms) => {
            if (seq === omniStreamControl.selectSeq) {
              useOmniWorkbenchStore.getState().setPendingForms(forms);
            }
          })
          .catch(() => {});

        const mapped = mapPersistedMessages(messages);
        const persistedDiffs = dedupeDiffs(
          [...mapped].reverse().flatMap((entry) => entry.diffs),
        );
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
    [client, notify],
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

  const renameSession = useCallback(
    async (sessionId: string, rawTitle: string) => {
      const title = rawTitle.trim();
      if (!title) return;
      try {
        const updated = await client.renameSession(sessionId, title);
        const store = useOmniWorkbenchStore.getState();
        store.setSessions(
          store.sessions.map((s: Session) => (s.id === updated.id ? updated : s)),
        );
        if (store.activeSession?.id === updated.id) store.setActiveSession(updated);
        notify("已重命名对话", "success");
      } catch (err) {
        notify(err instanceof Error ? err.message : "重命名失败", "error");
      }
    },
    [client, notify],
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await client.deleteSession(sessionId);
        const store = useOmniWorkbenchStore.getState();
        store.removeSession(sessionId);
        if (store.activeSession?.id === sessionId || readSessionIdFromUrl() === sessionId) {
          resetActiveSession();
          writeSessionUrl(null, true);
        }
        notify("已删除对话记录", "info");
      } catch (err) {
        notify(err instanceof Error ? err.message : "删除失败", "error");
      }
    },
    [client, notify],
  );

  const switchMode = useCallback(async (nextMode: InteractionMode) => {
    const store = useOmniWorkbenchStore.getState();
    if (nextMode === store.mode) return;
    store.setMode(nextMode);
    // Directly enter a clean new conversation page in the target mode (strict Chat/Code isolation)
    startNewSession();
  }, [startNewSession]);

  return {
    sessions,
    activeSession,
    selectSession,
    startNewSession,
    renameSession,
    deleteSession,
    switchMode,
  };
}
