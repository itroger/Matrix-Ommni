import {
  type ConnectionState,
  countPersistedMessageRows,
  type FailedRequestSnapshot,
  finalizeRunningParts,
  type OmniClient,
  type OmniStreamState,
  reduceOmniEvent,
} from "@matrix-agent/client-sdk";
import type {
  ApprovalRequest,
  ChatAttachment,
  OmniSSEEvent,
  PromptContext,
  Session,
} from "@matrix-agent/shared-types";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { writeSessionUrl } from "../lib/session-url.ts";
import { setCachedForms, upsertCachedSession } from "../queries/cache.ts";
import { queryKeys } from "../queries/keys.ts";
import {
  type InFlightSend,
  type OmniWorkbenchState,
  omniStreamControl,
  useOmniWorkbenchStore,
} from "../state/omni-workbench-store.ts";

/**
 * Events the Web client applies regardless of the open session. Forms are NOT
 * included: a form belongs to the session that requested it (event.sessionId /
 * form.sessionId), so a question from a background session must not surface in
 * the currently open one. Approval requests are answered by id through a
 * session-independent API, so they remain global.
 */
const GLOBAL_OMNI_EVENT_TYPES: ReadonlySet<string> = new Set([
  "approval.requested",
  "approval.resolved",
  "session.updated",
]);

/** Upper bound for background stop cleanup waiting on superseded send POSTs. */
const STOP_CLEANUP_TIMEOUT_MS = 5_000;

function errorStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        onTimeout?.();
        reject(new Error(message));
      },
      Math.max(0, timeoutMs),
    );
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function failedSendMessageKey(sessionId: string, messageId: string): string {
  return `${sessionId}\u0000${messageId}`;
}

function streamStateFromStore(
  store: OmniWorkbenchState,
  sessions: Session[],
  pendingApprovals: ApprovalRequest[],
): OmniStreamState {
  return {
    transcript: store.transcript,
    sessionDiffs: store.sessionDiffs,
    pendingApprovals,
    pendingForms: store.pendingForms,
    isRunning: store.isRunning,
    pendingTurns: store.pendingTurns,
    liveTps: store.liveTps,
    sessions,
    activeSession: store.activeSession,
    mode: store.mode,
  };
}

export function useStream(
  client: OmniClient,
  deps: {
    selectSession: (sessionId: string) => Promise<void>;
  },
) {
  const queryClient = useQueryClient();
  const baseUrl = client.baseUrl;
  // `liveTps` is deliberately NOT subscribed here: it mutates on every SSE
  // token delta, and this hook runs at the Workbench root. The Composer reads
  // it through a tiny store-subscribed leaf component instead.
  const isRunning = useOmniWorkbenchStore((s) => s.isRunning);
  const connectionState = useOmniWorkbenchStore((s) => s.connectionState);

  const applyOmniEvent = useCallback(
    (event: OmniSSEEvent) => {
      const store = useOmniWorkbenchStore.getState();
      const sessions = queryClient.getQueryData<Session[]>(queryKeys.sessions(baseUrl)) ?? [];
      const pendingApprovals =
        queryClient.getQueryData<ApprovalRequest[]>(queryKeys.approvals(baseUrl)) ?? [];
      const result = reduceOmniEvent(
        streamStateFromStore(store, sessions, pendingApprovals),
        event,
        {
          currentSessionId: store.activeSession?.id ?? null,
          mode: store.mode,
          metrics: omniStreamControl.metrics,
          snapshotCutoff: omniStreamControl.snapshotCutoff,
        },
      );
      const { sessions: nextSessions, pendingApprovals: nextApprovals, ...rest } = result.state;
      if (nextSessions !== undefined) {
        queryClient.setQueryData(queryKeys.sessions(baseUrl), nextSessions);
      }
      if (nextApprovals !== undefined) {
        queryClient.setQueryData(queryKeys.approvals(baseUrl), nextApprovals);
      }
      const patch: Partial<OmniWorkbenchState> = rest;
      if (event.type === "code.diff") {
        patch.selectedDiffPath = event.payload.filePath;
      }
      if (Object.keys(patch).length > 0) {
        useOmniWorkbenchStore.setState(patch);
      }
      for (const effect of result.effects) {
        switch (effect.kind) {
          case "approval-requested":
            store.notify(`Approval required: ${effect.toolName}`, "warn");
            break;
          case "form-requested":
            store.notify(`OpenCode question: ${effect.title}`, "warn");
            break;
          case "stream-error":
            store.notify(effect.message, "error");
            break;
          case "mode-switched":
            // The system transcript entry above is the Web's only signal.
            break;
        }
      }
    },
    [baseUrl, queryClient],
  );

  const handleSSEEvent = useCallback(
    (event: OmniSSEEvent) => {
      const currentSid = useOmniWorkbenchStore.getState().activeSession?.id ?? null;

      if (GLOBAL_OMNI_EVENT_TYPES.has(event.type)) {
        applyOmniEvent(event);
        return;
      }

      // Strictly ignore per-session streaming events unless they match the currently open session
      if (!currentSid || event.sessionId !== currentSid) {
        return;
      }

      applyOmniEvent(event);
    },
    [applyOmniEvent],
  );

  const refreshTelemetry = useCallback(async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.health(baseUrl) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.approvals(baseUrl) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.sessions(baseUrl) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.telemetry(baseUrl) }),
    ]);
  }, [baseUrl, queryClient]);

  const sendMessage = useCallback(
    async (
      rawText: string,
      attachments?: ChatAttachment[],
      options?: {
        originalMessageId?: string;
        context?: PromptContext;
        failedRequest?: FailedRequestSnapshot;
      },
    ) => {
      const presetSnapshot = options?.failedRequest;
      const content = (presetSnapshot?.content ?? rawText).trim();
      const outgoingAttachments = presetSnapshot ? presetSnapshot.attachments : attachments;
      if (!content && !outgoingAttachments?.length) return;
      const originalMessageId = options?.originalMessageId?.trim();
      const localUserId = originalMessageId || `user-${crypto.randomUUID()}`;
      let targetSessionId: string | null = null;
      let failedSendKey: string | null = null;
      let requestSnapshot: FailedRequestSnapshot | undefined = presetSnapshot
        ? {
            ...presetSnapshot,
            ...(presetSnapshot.context ? { context: { ...presetSnapshot.context } } : {}),
            ...(presetSnapshot.attachments
              ? { attachments: presetSnapshot.attachments.map((a) => ({ ...a })) }
              : {}),
          }
        : undefined;

      // Capture the stop generation and previous stop synchronously so a stop
      // triggered right after this call deterministically supersedes the send.
      const startStopSeq = omniStreamControl.stopSeq;
      const previousAbort = omniStreamControl.abortInFlight;
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const sendController = new AbortController();
      let clientRequestId: string = crypto.randomUUID();
      const tracker: InFlightSend = {
        sessionId: useOmniWorkbenchStore.getState().activeSession?.id ?? null,
        stopSeq: startStopSeq,
        superseded: false,
        accepted: false,
        clientRequestId,
        acceptedMessageId: null,
        taskSeq: 0,
        controller: sendController,
        settled: false,
        done,
      };
      omniStreamControl.inflightSends.add(tracker);

      try {
        // A send issued right after "stop" must wait for the abort to settle,
        // otherwise its POST can be canceled by the still-running abort.
        if (previousAbort) {
          await previousAbort;
          if (tracker.superseded) return;
        }

        const store = useOmniWorkbenchStore.getState();
        const requestedTurnMode = presetSnapshot?.turnMode ?? store.turnMode;
        const requestedMode = presetSnapshot?.mode ?? store.mode;
        if (!requestSnapshot) {
          const modelTier = store.modelTierByMode[requestedMode];
          const localModelId =
            modelTier === "local" ? store.localModelByMode[requestedMode] : undefined;
          const context = options?.context;
          requestSnapshot = {
            mode: store.activeSession?.mode ?? requestedMode,
            turnMode: requestedTurnMode,
            content,
            platform: "web",
            modelTier,
            ...(localModelId ? { localModelId } : {}),
            ...(context ? { context: { ...context } } : {}),
            ...(outgoingAttachments?.length
              ? { attachments: outgoingAttachments.map((a) => ({ ...a })) }
              : {}),
          };
        }
        const snapshot = requestSnapshot;
        let current = store.activeSession;
        if (!current) {
          const selectSeq = omniStreamControl.selectSeq;
          current = await client.createSession({
            mode: snapshot.mode,
            title: (snapshot.content || snapshot.attachments?.[0]?.name || "Attachment").slice(
              0,
              56,
            ),
            workspacePath:
              snapshot.turnMode === "code" ? store.workspacePath || undefined : undefined,
            modelTier: snapshot.modelTier ?? store.modelTierByMode[requestedMode],
          });
          const created = current;
          // The user pressed "stop" while the session was being created: do
          // not select the new session or send the message.
          if (tracker.superseded) return;
          const after = useOmniWorkbenchStore.getState();
          upsertCachedSession(queryClient, baseUrl, created);
          // If the user switched to another session while createSession was in
          // flight, do not clobber the newly selected session.
          if (selectSeq !== omniStreamControl.selectSeq || after.activeSession !== null) {
            return;
          }
          after.setActiveSession(created);
          after.setWorkspacePath(created.workspacePath ?? "");
          writeSessionUrl(created.id, true);
        }
        targetSessionId = current.id;
        failedSendKey = failedSendMessageKey(targetSessionId, localUserId);
        const retryRequestId = originalMessageId
          ? omniStreamControl.failedSendClientRequestIds.get(failedSendKey)
          : undefined;
        if (retryRequestId) {
          clientRequestId = retryRequestId;
          tracker.clientRequestId = retryRequestId;
        }
        tracker.sessionId = targetSessionId;
        tracker.taskSeq = ++omniStreamControl.sendSeq;
        omniStreamControl.latestSendSeqBySession.set(targetSessionId, tracker.taskSeq);

        const latest = useOmniWorkbenchStore.getState();
        const optimisticEntry = {
          id: localUserId,
          role: "user" as const,
          mode: snapshot.mode,
          content: snapshot.content,
          ...(snapshot.attachments?.length ? { attachments: snapshot.attachments } : {}),
          parts: [],
          diffs: [],
          streaming: false,
          // No DB row yet: the server persists the user message only when the
          // turn actually starts executing (it may be queued, HTTP 202).
          pending: true,
          failedRequest: snapshot,
          createdAt: new Date().toISOString(),
        };
        const beforeSend = useOmniWorkbenchStore.getState();
        if (beforeSend.transcript.some((entry) => entry.id === localUserId)) {
          // Retrying the same failed message updates its existing bubble in
          // place instead of duplicating the transcript row.
          beforeSend.setTranscript(
            beforeSend.transcript.map((entry) =>
              entry.id === localUserId ? optimisticEntry : entry,
            ),
          );
        } else {
          beforeSend.appendTranscriptEntry(optimisticEntry);
        }

        latest.setIsRunning(true);
        const { messageId, deduplicated } = await client.sendMessage(
          current.id,
          {
            turnMode: snapshot.turnMode,
            content: snapshot.content,
            platform: snapshot.platform,
            ...(snapshot.modelTier ? { modelTier: snapshot.modelTier } : {}),
            clientRequestId,
            ...(snapshot.localModelId ? { localModelId: snapshot.localModelId } : {}),
            ...(snapshot.cloudModelId ? { cloudModelId: snapshot.cloudModelId } : {}),
            ...(snapshot.context ? { context: snapshot.context } : {}),
            ...(snapshot.attachments?.length ? { attachments: snapshot.attachments } : {}),
          },
          sendController.signal,
        );
        if (failedSendKey) omniStreamControl.failedSendClientRequestIds.delete(failedSendKey);
        tracker.accepted = true;
        tracker.acceptedMessageId = messageId;
        // A stop that raced this POST already cleared the optimistic bubble;
        // its cleanup pass aborts this accepted turn once the request settles.
        // Do not resurrect the bubble or running state here.
        if (tracker.superseded) return;
        // If the user switched sessions while the POST was in flight, skip
        // mutating the other session's transcript.
        const afterSend = useOmniWorkbenchStore.getState();
        if (afterSend.activeSession?.id !== targetSessionId) return;
        if (deduplicated) {
          // The server already had this exact request (e.g. a lost response
          // from an earlier attempt whose turn may even have finished). Reload
          // the authoritative history/stream state instead of leaving the
          // optimistic bubble pending and waiting for events that will never
          // arrive: a completed retry restores history and stops running.
          await deps.selectSession(targetSessionId);
          return;
        }
        // Tag the optimistic bubble with the turn's reserved id so SSE
        // turn.queued/turn.started/turn.queue.cleared events can reconcile it.
        // The queued echo may have raced the 202 response; drop the local
        // duplicate instead.
        const echoedQueued = afterSend.transcript.some(
          (entry) => entry.id === `queued-${messageId}`,
        );
        if (echoedQueued) {
          afterSend.removeTranscriptEntry(localUserId);
        } else {
          afterSend.setTranscript(
            afterSend.transcript.map((entry) =>
              entry.id === localUserId
                ? {
                    ...entry,
                    turnMessageId: messageId,
                    pending: true,
                    failed: false,
                    error: undefined,
                    failedRequest: undefined,
                  }
                : entry,
            ),
          );
        }
      } catch (err) {
        // Keep the idempotency key for an explicit retry of this same failed
        // message (for example after the response was lost or all automatic
        // retries failed). The key is bound to the original message id so a
        // different logical request with identical content never reuses it.
        if (!tracker.superseded && targetSessionId) {
          const key = failedSendKey ?? failedSendMessageKey(targetSessionId, localUserId);
          if (omniStreamControl.failedSendClientRequestIds.size >= 50) {
            const oldest = omniStreamControl.failedSendClientRequestIds.keys().next().value;
            if (oldest !== undefined) {
              omniStreamControl.failedSendClientRequestIds.delete(oldest);
            }
          }
          omniStreamControl.failedSendClientRequestIds.set(key, clientRequestId);
        }
        // A superseded send was canceled by the user: its optimistic bubble was
        // already removed by abortGeneration, and any server error (typically a
        // 409 because the stop won) should not surface as a failure toast.
        if (tracker.superseded) {
          useOmniWorkbenchStore.getState().removeTranscriptEntry(localUserId);
          return;
        }
        const store = useOmniWorkbenchStore.getState();
        if (targetSessionId === null || store.activeSession?.id === targetSessionId) {
          // Keep the failed user bubble together with the complete request
          // snapshot so an explicit retry replays the same attachment,
          // context, model and mode payload with the original clientRequestId.
          const failureMessage = err instanceof Error ? err.message : "Failed to send message";
          const fallbackSnapshot: FailedRequestSnapshot =
            requestSnapshot ??
            (() => {
              const fallbackMode = store.activeSession?.mode ?? store.mode;
              const fallbackTier = store.modelTierByMode[fallbackMode];
              const fallbackLocalId =
                fallbackTier === "local" ? store.localModelByMode[fallbackMode] : undefined;
              return {
                mode: fallbackMode,
                turnMode: presetSnapshot?.turnMode ?? store.turnMode,
                content,
                platform: "web" as const,
                modelTier: fallbackTier,
                ...(fallbackLocalId ? { localModelId: fallbackLocalId } : {}),
                ...(options?.context ? { context: { ...options.context } } : {}),
                ...(outgoingAttachments?.length
                  ? { attachments: outgoingAttachments.map((a) => ({ ...a })) }
                  : {}),
              };
            })();
          const failedEntry = {
            id: localUserId,
            role: "user" as const,
            mode: fallbackSnapshot.mode,
            content: fallbackSnapshot.content,
            ...(fallbackSnapshot.attachments?.length
              ? { attachments: fallbackSnapshot.attachments }
              : {}),
            parts: [],
            diffs: [],
            streaming: false,
            pending: false,
            failed: true,
            error: failureMessage,
            failedRequest: fallbackSnapshot,
            createdAt: new Date().toISOString(),
          };
          const existing = store.transcript.find((entry) => entry.id === localUserId);
          if (existing) {
            store.setTranscript(
              store.transcript.map((entry) =>
                entry.id === localUserId
                  ? {
                      ...entry,
                      pending: false,
                      failed: true,
                      error: failureMessage,
                      streaming: false,
                      failedRequest: fallbackSnapshot,
                    }
                  : entry,
              ),
            );
          } else {
            store.appendTranscriptEntry(failedEntry);
          }
          const afterFailure = useOmniWorkbenchStore.getState();
          // Do not clobber isRunning if an earlier turn is still streaming or queued.
          if (
            afterFailure.pendingTurns === 0 &&
            !afterFailure.transcript.some((entry) => entry.streaming)
          ) {
            afterFailure.setIsRunning(false);
          }
        }
        store.notify(err instanceof Error ? err.message : "Failed to send message", "error");
      } finally {
        tracker.settled = true;
        omniStreamControl.inflightSends.delete(tracker);
        resolveDone();
      }
    },
    [baseUrl, client, deps.selectSession, queryClient],
  );

  const abortGeneration = useCallback(async () => {
    const store = useOmniWorkbenchStore.getState();
    const sid = store.activeSession?.id ?? null;
    const previousAbort = omniStreamControl.abortInFlight;
    const stopSeq = ++omniStreamControl.stopSeq;

    // Sends started before this stop are superseded so their continuations
    // never resurrect UI state. The abort request is still sent immediately;
    // if one of these late POSTs is accepted after it, the cleanup pass aborts
    // that session again once the send settles.
    const supersededSends: InFlightSend[] = [];
    for (const send of omniStreamControl.inflightSends) {
      if (
        send.stopSeq < stopSeq &&
        (sid === null || send.sessionId === null || send.sessionId === sid)
      ) {
        send.superseded = true;
        supersededSends.push(send);
      }
    }

    omniStreamControl.snapshotCutoff.clear();
    const completedAtMs = Date.now();
    store.setIsRunning(false);
    store.setPendingTurns(0);
    store.setLiveTps(0);
    // Queued turns are dropped server-side by the abort and their user
    // messages are never persisted: remove their optimistic bubbles now (the
    // follow-up turn.queue.cleared SSE event is the authoritative cleanup and
    // no-ops when the tail is already clean).
    store.setTranscript(
      store.transcript
        .filter((entry) => !(entry.role === "user" && entry.pending))
        .map((m) => {
          if (!m.streaming) return m;
          return {
            ...m,
            streaming: false,
            completedAtMs,
            parts: finalizeRunningParts(m.parts, "用户已中断，未收到工具结果", completedAtMs),
          };
        }),
    );

    const cleanupDeadline = Date.now() + STOP_CLEANUP_TIMEOUT_MS;
    const initialTargets = new Set<string>();
    if (sid) initialTargets.add(sid);
    for (const send of supersededSends) {
      if (send.sessionId) initialTargets.add(send.sessionId);
    }
    const abortRequests = async (
      requests: Array<{ sessionId: string; messageId?: string }>,
      deadline: number,
    ): Promise<unknown[]> => {
      const results = await Promise.all(
        requests.map(async ({ sessionId, messageId }) => {
          if (deadline - Date.now() <= 0) return new Error("停止请求超时");
          const controller = new AbortController();
          try {
            await withTimeout(
              client.abortSession(sessionId, controller.signal, {
                ...(messageId ? { messageId } : {}),
              }),
              deadline - Date.now(),
              "停止请求超时",
              () => controller.abort(),
            );
            return null;
          } catch (err) {
            // A concurrent truncate may have already stopped the turn (409).
            return errorStatus(err) === 409 ? null : err;
          }
        }),
      );
      return results.filter((err) => err !== null);
    };
    const notifyAbortErrors = (errors: unknown[], label: string) => {
      const first = errors[0];
      const message = first instanceof Error ? first.message : String(first ?? "");
      useOmniWorkbenchStore.getState().notify(message ? `${label}: ${message}` : label, "error");
    };
    // Send the stop request right away instead of waiting for in-flight send
    // POSTs, which may be slow or stalled.
    const initialAbort = abortRequests(
      [...initialTargets].map((sessionId) => ({ sessionId })),
      cleanupDeadline,
    );

    let request: Promise<void> | null = null;
    request = (async (): Promise<void> => {
      try {
        const initialErrors = await initialAbort;
        // Wait for any earlier stop's cleanup before attaching late aborts, so
        // an old send can never abort a newer turn started after this stop.
        let previousTimedOut = false;
        if (previousAbort) {
          if (cleanupDeadline - Date.now() > 0) {
            try {
              await withTimeout(previousAbort, cleanupDeadline - Date.now(), "之前的停止清理超时");
            } catch {
              previousTimedOut = true;
            }
          } else {
            previousTimedOut = true;
          }
        }
        const pendingSends = supersededSends.filter((send) => !send.settled);
        let sendsSettled = true;
        if (pendingSends.length > 0) {
          const budget = cleanupDeadline - Date.now();
          if (budget <= 0) {
            sendsSettled = false;
          } else {
            try {
              await withTimeout(
                Promise.all(pendingSends.map((send) => send.done.catch(() => {}))),
                budget,
                "等待发送请求超时",
              );
            } catch {
              sendsSettled = false;
            }
          }
        }
        if (!sendsSettled) {
          // Cancel the underlying fetch requests so a timed-out cleanup does
          // not leave them running in the background.
          for (const send of pendingSends) {
            if (!send.settled) send.controller.abort();
          }
        }
        const lateTargetKeys = new Set<string>();
        const lateTargets: Array<{ sessionId: string; messageId?: string }> = [];
        for (const send of supersededSends) {
          if (!send.accepted || !send.sessionId) continue;
          const latestTaskSeq = omniStreamControl.latestSendSeqBySession.get(send.sessionId);
          // Never let a late cleanup abort a newer task started after this send.
          if (send.taskSeq > 0 && latestTaskSeq !== undefined && latestTaskSeq > send.taskSeq) {
            continue;
          }
          const messageId = send.acceptedMessageId ?? undefined;
          const key = `${send.sessionId}:${messageId ?? ""}`;
          if (lateTargetKeys.has(key)) continue;
          lateTargetKeys.add(key);
          lateTargets.push({
            sessionId: send.sessionId,
            ...(messageId ? { messageId } : {}),
          });
        }
        let cleanupTimedOut = !sendsSettled || previousTimedOut;
        let lateErrors: unknown[] = [];
        if (lateTargets.length > 0) {
          if (cleanupDeadline - Date.now() > 0) {
            lateErrors = await abortRequests(lateTargets, cleanupDeadline);
          } else {
            cleanupTimedOut = true;
          }
        }
        if (lateErrors.length > 0) notifyAbortErrors(lateErrors, "停止清理失败");
        if (cleanupTimedOut) {
          useOmniWorkbenchStore.getState().notify("停止清理超时，稍后可能需要再次停止", "warn");
        }
        if (initialErrors.length > 0) notifyAbortErrors(initialErrors, "停止请求失败");
      } catch (err) {
        // Background cleanup must never reject into an unhandled promise.
        const message = err instanceof Error ? err.message : String(err);
        useOmniWorkbenchStore.getState().notify(`停止清理失败: ${message}`, "error");
      } finally {
        if (request && omniStreamControl.abortInFlight === request) {
          omniStreamControl.abortInFlight = null;
        }
      }
    })();
    omniStreamControl.abortInFlight = request;
    await initialAbort;
    store.notify("Generation interrupted", "warn");
  }, [client]);

  const recallMessage = useCallback(
    async (entryIndex: number): Promise<string | null> => {
      const store = useOmniWorkbenchStore.getState();
      const target = store.transcript[entryIndex];
      if (!target || target.role !== "user") return null;
      const targetId = target.id;
      const sid = store.activeSession?.id ?? null;

      // An in-flight "stop" must finish first, otherwise the truncate below
      // races the server-side abort and fails with SESSION_BUSY.
      await omniStreamControl.abortInFlight;

      const postAbort = useOmniWorkbenchStore.getState();
      if ((postAbort.activeSession?.id ?? null) !== sid) return null;
      const cutIndex = postAbort.transcript.findIndex((entry) => entry.id === targetId);
      if (cutIndex < 0) return null;

      // deleteCount = persisted rows removed from the END of the history. The
      // server resolves the absolute cut itself, so a session longer than the
      // 100-message window returned by GET /sessions/:id can no longer shift
      // the truncate position and destroy kept messages.
      const deleteCount = countPersistedMessageRows(postAbort.transcript.slice(cutIndex));

      try {
        if (sid) {
          await client.truncateSession(sid, { deleteCount });
        }
        const latest = useOmniWorkbenchStore.getState();
        if ((latest.activeSession?.id ?? null) !== sid) return null;
        const latestCutIndex = latest.transcript.findIndex((entry) => entry.id === targetId);
        if (latestCutIndex < 0) return null;
        latest.setIsRunning(false);
        latest.setLiveTps(0);
        latest.setTranscript(latest.transcript.slice(0, latestCutIndex));
        latest.notify("已撤回对话，提示词已回填至输入框", "info");
        return target.content;
      } catch (err) {
        useOmniWorkbenchStore
          .getState()
          .notify(err instanceof Error ? err.message : "撤回失败", "error");
        return null;
      }
    },
    [client],
  );

  const regenerateMessage = useCallback(
    async (entryIndex: number): Promise<void> => {
      const store = useOmniWorkbenchStore.getState();
      const transcript = store.transcript;
      const target = transcript[entryIndex];
      if (!target || target.role !== "assistant") return;

      // Find the preceding user message that triggered this assistant turn
      let userIndex = -1;
      for (let i = entryIndex - 1; i >= 0; i--) {
        if (transcript[i]?.role === "user") {
          userIndex = i;
          break;
        }
      }
      if (userIndex < 0) return;

      const userEntry = transcript[userIndex]!;
      const userId = userEntry.id;
      const userPrompt = userEntry.content;
      const userAttachments = userEntry.attachments;
      const sid = store.activeSession?.id ?? null;

      // Wait for an in-flight "stop" so truncate does not race the abort.
      await omniStreamControl.abortInFlight;

      const postAbort = useOmniWorkbenchStore.getState();
      if ((postAbort.activeSession?.id ?? null) !== sid) return;
      const cutIndex = postAbort.transcript.findIndex((entry) => entry.id === userId);
      if (cutIndex < 0) return;
      const deleteCount = countPersistedMessageRows(postAbort.transcript.slice(cutIndex));

      try {
        if (sid) {
          await client.truncateSession(sid, { deleteCount });
        }
        const latest = useOmniWorkbenchStore.getState();
        if ((latest.activeSession?.id ?? null) !== sid) return;
        const latestCutIndex = latest.transcript.findIndex((entry) => entry.id === userId);
        if (latestCutIndex < 0) return;
        latest.setIsRunning(false);
        latest.setLiveTps(0);
        latest.setTranscript(latest.transcript.slice(0, latestCutIndex));
        // An explicit retry of the same user turn reuses its original message
        // id so a request that already reached the server is deduplicated.
        await sendMessage(userPrompt, userAttachments, { originalMessageId: userId });
      } catch (err) {
        useOmniWorkbenchStore
          .getState()
          .notify(err instanceof Error ? err.message : "重做失败", "error");
      }
    },
    [client, sendMessage],
  );

  const retryFailedMessage = useCallback(
    async (entryIndex: number): Promise<void> => {
      const store = useOmniWorkbenchStore.getState();
      const target = store.transcript[entryIndex];
      if (!target || target.role !== "user" || !target.failed) return;
      const snapshot: FailedRequestSnapshot = target.failedRequest ?? {
        mode: target.mode,
        turnMode: store.turnMode,
        content: target.content,
        platform: "web",
        modelTier: store.modelTierByMode[store.mode],
        ...(store.modelTierByMode[store.mode] === "local" && store.localModelByMode[store.mode]
          ? { localModelId: store.localModelByMode[store.mode] }
          : {}),
        ...(target.attachments?.length ? { attachments: target.attachments } : {}),
      };
      await sendMessage(snapshot.content, snapshot.attachments, {
        originalMessageId: target.id,
        failedRequest: snapshot,
      });
    },
    [sendMessage],
  );

  const editAndResendMessage = useCallback(
    async (entryIndex: number, rawContent: string): Promise<void> => {
      const nextContent = rawContent.trim();
      const store = useOmniWorkbenchStore.getState();
      const target = store.transcript[entryIndex];
      if (!nextContent || !target || target.role !== "user") return;
      const targetId = target.id;
      const sid = store.activeSession?.id ?? null;

      // Wait for an in-flight "stop" so truncate does not race the abort.
      await omniStreamControl.abortInFlight;

      const postAbort = useOmniWorkbenchStore.getState();
      if ((postAbort.activeSession?.id ?? null) !== sid) return;
      const cutIndex = postAbort.transcript.findIndex((entry) => entry.id === targetId);
      if (cutIndex < 0) return;
      const deleteCount = countPersistedMessageRows(postAbort.transcript.slice(cutIndex));

      try {
        if (sid) {
          await client.truncateSession(sid, { deleteCount });
        }
        const latest = useOmniWorkbenchStore.getState();
        if ((latest.activeSession?.id ?? null) !== sid) return;
        const latestCutIndex = latest.transcript.findIndex((entry) => entry.id === targetId);
        if (latestCutIndex < 0) return;
        latest.setIsRunning(false);
        latest.setLiveTps(0);
        latest.setTranscript(latest.transcript.slice(0, latestCutIndex));
        await sendMessage(nextContent);
      } catch (err) {
        useOmniWorkbenchStore
          .getState()
          .notify(err instanceof Error ? err.message : "修改重做失败", "error");
      }
    },
    [client, sendMessage],
  );

  // A reconnect can miss tool/reasoning/approval events that are no longer in
  // the SSE replay ring. Re-fetch the active session snapshot and approvals.
  const lastConnectionStateRef = useRef<ConnectionState>("connecting");
  useEffect(() => {
    const previous = lastConnectionStateRef.current;
    lastConnectionStateRef.current = connectionState;
    if (connectionState !== "connected" || previous !== "reconnecting") return;

    const store = useOmniWorkbenchStore.getState();
    const sessionId = store.activeSession?.id ?? null;
    if (sessionId) void deps.selectSession(sessionId);
    void queryClient.invalidateQueries({ queryKey: queryKeys.approvals(baseUrl) });
    if (sessionId) {
      void queryClient
        .fetchQuery({
          queryKey: queryKeys.forms(baseUrl, sessionId),
          queryFn: () => client.listForms(sessionId),
          staleTime: 0,
        })
        .then((forms) => {
          setCachedForms(queryClient, baseUrl, sessionId, forms);
          const latest = useOmniWorkbenchStore.getState();
          if (latest.activeSession?.id === sessionId) latest.setPendingForms(forms);
        })
        .catch(() => {});
    }
  }, [baseUrl, client, connectionState, deps.selectSession, queryClient]);

  const findProjectFiles = useCallback(
    async (query: string) => {
      const store = useOmniWorkbenchStore.getState();
      const workspacePath = store.workspacePath || undefined;
      if (!workspacePath) return [];
      try {
        if (!query.trim()) {
          return await client.listProjectFiles({ workspacePath });
        }
        return await client.findProjectFiles({
          query: query.trim(),
          limit: 12,
          workspacePath,
        });
      } catch {
        return [];
      }
    },
    [client],
  );

  return {
    isRunning,
    connectionState,
    handleSSEEvent,
    refreshTelemetry,
    sendMessage,
    findProjectFiles,
    abortGeneration,
    recallMessage,
    regenerateMessage,
    retryFailedMessage,
    editAndResendMessage,
  };
}
