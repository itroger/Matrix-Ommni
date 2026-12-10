"use client";

import {
  type ConnectionState,
  countPersistedMessageRows,
  finalizeRunningParts,
  finalizeRunningTools,
  type MCPToolSummary,
  type OmniClient,
  type OmniStreamState,
  reduceOmniEvent,
  webOmniReduceOptions,
} from "@matrix-agent/client-sdk";
import type { ChatAttachment, OmniSSEEvent } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useRef } from "react";
import {
  omniStreamControl,
  useOmniWorkbenchStore,
  type OmniWorkbenchState,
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

function streamStateFromStore(store: OmniWorkbenchState): OmniStreamState {
  return {
    transcript: store.transcript,
    sessionDiffs: store.sessionDiffs,
    pendingApprovals: store.pendingApprovals,
    pendingForms: store.pendingForms,
    isRunning: store.isRunning,
    pendingTurns: store.pendingTurns,
    liveTps: store.liveTps,
    sessions: store.sessions,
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
  // `liveTps` is deliberately NOT subscribed here: it mutates on every SSE
  // token delta, and this hook runs at the Workbench root. The Composer reads
  // it through a tiny store-subscribed leaf component instead.
  const isRunning = useOmniWorkbenchStore((s) => s.isRunning);
  const connectionState = useOmniWorkbenchStore((s) => s.connectionState);

  const applyOmniEvent = useCallback((event: OmniSSEEvent) => {
    const store = useOmniWorkbenchStore.getState();
    const result = reduceOmniEvent(streamStateFromStore(store), event, {
      currentSessionId: store.activeSession?.id ?? null,
      mode: store.mode,
      metrics: omniStreamControl.metrics,
      snapshotCutoff: omniStreamControl.snapshotCutoff,
      options: webOmniReduceOptions,
    });
    const patch: Partial<OmniWorkbenchState> = result.state;
    if (event.type === "code.diff") {
      patch.selectedDiffPath = event.payload.filePath;
    }
    useOmniWorkbenchStore.setState(patch);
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
  }, []);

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
    const store = useOmniWorkbenchStore.getState();
    const isCode = store.mode === "code";
    const workspace = store.workspacePath || undefined;
    const [health, tools, approvals, list, commands, skills, references, chatSkills] =
      await Promise.all([
        client.getHealth().catch(() => null),
        // Code mode must mirror OpenCode's mcp.list (what CodeMcpPanel renders),
        // not the Matrix Chat registry — same branch as the CLI's refreshStatus.
        isCode
          ? client
              .listOpenCodeMCP(workspace)
              .then((servers): MCPToolSummary[] =>
                servers.map((server) => ({
                  name: server.title || server.name,
                  serverId: server.name,
                  description: `OpenCode MCP · ${server.status}`,
                  riskLevel: "low",
                  inputSchema: {},
                })),
              )
              .catch(() => [] as MCPToolSummary[])
          : client.listMCPTools().catch(() => [] as MCPToolSummary[]),
        client.listPendingApprovals().catch(() => []),
        client.listSessions().catch(() => null),
        isCode ? client.listOpenCodeCommands(workspace).catch(() => []) : Promise.resolve([]),
        isCode ? client.listOpenCodeSkills(workspace).catch(() => []) : Promise.resolve([]),
        isCode ? client.listOpenCodeReferences(workspace).catch(() => []) : Promise.resolve([]),
        !isCode ? client.listChatWorkspaceSkills().catch(() => []) : Promise.resolve([]),
      ]);
    const latest = useOmniWorkbenchStore.getState();
    if (health) latest.setHealth(health);
    if (latest.mode === (isCode ? "code" : "chat")) {
      latest.setMcpTools(tools);
      if (isCode) {
        latest.setOpencodeCommands(commands);
        latest.setOpencodeSkills(skills);
        latest.setOpencodeReferences(references);
      } else {
        latest.setChatSkills(chatSkills);
      }
    }
    latest.setPendingApprovals(approvals);
    if (list) latest.setSessions(list);
  }, [client]);

  const sendMessage = useCallback(
    async (rawText: string, attachments?: ChatAttachment[]) => {
      const content = rawText.trim();
      if (!content && !attachments?.length) return;
      let localUserId: string | null = null;
      let targetSessionId: string | null = null;

      try {
        const store = useOmniWorkbenchStore.getState();
        let current = store.activeSession;
        if (!current) {
          current = await client.createSession({
            mode: store.mode,
            title: (content || attachments?.[0]?.name || "Attachment").slice(0, 56),
            workspacePath:
              store.mode === "code" && store.workspacePath ? store.workspacePath : undefined,
            modelTier: store.modelTierByMode[store.mode],
          });
          const created = current;
          const after = useOmniWorkbenchStore.getState();
          after.upsertSession(created);
          // If the user switched to another session while createSession was in
          // flight, do not clobber the newly selected session.
          if (after.activeSession !== null && after.activeSession.id !== created.id) {
            return;
          }
          after.setActiveSession(created);
          if (typeof window !== "undefined") {
            window.sessionStorage.setItem("matrix-active-session-id", created.id);
          }
        }
        targetSessionId = current.id;

        localUserId = `user-${crypto.randomUUID()}`;
        useOmniWorkbenchStore.getState().appendTranscriptEntry({
          id: localUserId,
          role: "user",
          mode: current.mode,
          content,
          ...(attachments?.length ? { attachments } : {}),
          tools: [],
          parts: [],
          diffs: [],
          streaming: false,
          // No DB row yet: the server persists the user message only when the
          // turn actually starts executing (it may be queued, HTTP 202).
          pending: true,
          createdAt: new Date().toISOString(),
        });

        const latest = useOmniWorkbenchStore.getState();
        latest.setIsRunning(true);
        const slashMatch =
          current.mode === "code" ? content.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/) : null;
        const matchedCommand = slashMatch
          ? latest.opencodeCommands.find((cmd) => cmd.name === slashMatch[1])
          : undefined;
        const modelTier = latest.modelTierByMode[latest.mode];
        const localModelId =
          modelTier === "local" ? latest.localModelByMode[latest.mode] : undefined;
        const { messageId } = matchedCommand
          ? await client.runSessionCommand(current.id, {
              name: matchedCommand.name,
              text: (slashMatch?.[2] ?? "").trim(),
              platform: "web",
              modelTier,
              ...(localModelId ? { localModelId } : {}),
              ...(attachments?.length ? { attachments } : {}),
            })
          : await client.sendMessage(current.id, {
              content,
              platform: "web",
              modelTier,
              ...(localModelId ? { localModelId } : {}),
              ...(attachments?.length ? { attachments } : {}),
            });
        // Tag the optimistic bubble with the turn's reserved id so SSE
        // turn.queued/turn.started/turn.queue.cleared events can reconcile it.
        // If the user switched sessions while the POST was in flight, skip
        // mutating the other session's transcript.
        const afterSend = useOmniWorkbenchStore.getState();
        if (afterSend.activeSession?.id !== targetSessionId) return;
        const echoedQueued = afterSend.transcript.some(
          (entry) => entry.id === `queued-${messageId}`,
        );
        if (echoedQueued) {
          afterSend.removeTranscriptEntry(localUserId);
        } else {
          afterSend.setTranscript(
            afterSend.transcript.map((entry) =>
              entry.id === localUserId
                ? { ...entry, turnMessageId: messageId, pending: true }
                : entry,
            ),
          );
        }
      } catch (err) {
        const store = useOmniWorkbenchStore.getState();
        if (targetSessionId === null || store.activeSession?.id === targetSessionId) {
          // The server never accepted this turn (e.g. SESSION_BUSY): roll back the
          // optimistic user bubble so the transcript matches the persisted history.
          if (localUserId) {
            store.removeTranscriptEntry(localUserId);
          }
          const afterRollback = useOmniWorkbenchStore.getState();
          // Do not clobber isRunning if an earlier turn is still streaming or queued.
          if (
            afterRollback.pendingTurns === 0 &&
            !afterRollback.transcript.some((entry) => entry.streaming)
          ) {
            afterRollback.setIsRunning(false);
          }
        }
        store.notify(err instanceof Error ? err.message : "Failed to send message", "error");
      }
    },
    [client],
  );

  const abortGeneration = useCallback(async () => {
    const store = useOmniWorkbenchStore.getState();
    const sid = store.activeSession?.id ?? null;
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
          tools: finalizeRunningTools(
            m.tools,
            "用户已中断，未收到工具结果",
            completedAtMs,
          ),
          parts: finalizeRunningParts(m.parts, "用户已中断，未收到工具结果", completedAtMs),
        };
      }),
    );
    if (sid) {
      let request: Promise<void> | null = null;
      request = (async (): Promise<void> => {
        try {
          await client.abortSession(sid);
        } catch {
          // A concurrent truncate may have already stopped the turn (409).
        } finally {
          if (request && omniStreamControl.abortInFlight === request) {
            omniStreamControl.abortInFlight = null;
          }
        }
      })();
      omniStreamControl.abortInFlight = request;
      await request;
    }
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
        useOmniWorkbenchStore.getState().notify(err instanceof Error ? err.message : "撤回失败", "error");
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
        await sendMessage(userPrompt, userAttachments);
      } catch (err) {
        useOmniWorkbenchStore.getState().notify(err instanceof Error ? err.message : "重做失败", "error");
      }
    },
    [client, sendMessage],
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
        useOmniWorkbenchStore.getState().notify(err instanceof Error ? err.message : "修改重做失败", "error");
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
    void client
      .listPendingApprovals()
      .then((approvals) => useOmniWorkbenchStore.getState().setPendingApprovals(approvals))
      .catch(() => {});
    if (sessionId) {
      void client
        .listForms(sessionId)
        .then((forms) => useOmniWorkbenchStore.getState().setPendingForms(forms))
        .catch(() => {});
    }
  }, [client, connectionState, deps.selectSession]);

  const activateSkill = useCallback(
    async (skillId: string, resume = false) => {
      const store = useOmniWorkbenchStore.getState();
      if (store.mode !== "code") {
        store.notify("Skill 仅在 Code 模式下可用", "warn");
        return;
      }
      const skill = store.opencodeSkills.find((s) => s.id === skillId || s.name === skillId);
      const targetId = skill?.id ?? skillId;
      try {
        let current = store.activeSession;
        if (!current) {
          current = await client.createSession({
            mode: "code",
            title: `[skill] ${skill?.name ?? targetId}`.slice(0, 56),
            workspacePath: store.workspacePath || undefined,
            modelTier: store.modelTierByMode.code,
          });
          const after = useOmniWorkbenchStore.getState();
          after.upsertSession(current);
          after.setActiveSession(current);
          if (typeof window !== "undefined") {
            window.sessionStorage.setItem("matrix-active-session-id", current.id);
          }
        }
        const latest = useOmniWorkbenchStore.getState();
        const modelTier = latest.modelTierByMode.code;
        const localModelId = modelTier === "local" ? latest.localModelByMode.code : undefined;
        if (resume) latest.setIsRunning(true);
        await client.activateSessionSkill(current.id, {
          id: targetId,
          resume,
          platform: "web",
          modelTier,
          ...(localModelId ? { localModelId } : {}),
        });
        useOmniWorkbenchStore
          .getState()
          .notify(
            resume
              ? `已激活并续跑 Skill: ${skill?.name ?? targetId}`
              : `已激活 Skill: ${skill?.name ?? targetId}`,
            "success",
          );
      } catch (err) {
        const latest = useOmniWorkbenchStore.getState();
        if (resume) latest.setIsRunning(false);
        latest.notify(err instanceof Error ? err.message : "Skill 激活失败", "error");
      }
    },
    [client],
  );

  const findOpenCodeFiles = useCallback(
    async (query: string) => {
      const store = useOmniWorkbenchStore.getState();
      if (store.mode !== "code") return [];
      const workspacePath = store.workspacePath || undefined;
      try {
        if (!query.trim()) {
          return await client.listOpenCodeFiles({ workspacePath });
        }
        return await client.findOpenCodeFiles({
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
    activateSkill,
    findOpenCodeFiles,
    abortGeneration,
    recallMessage,
    regenerateMessage,
    editAndResendMessage,
  };
}
