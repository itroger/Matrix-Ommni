"use client";

import type { ApprovalDecision, CodeDiffPayload, InteractionMode } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useOmniWorkbench } from "../../hooks/use-omni-workbench.ts";
import { useMastraTts } from "../../hooks/use-mastra-voice.ts";
import { cn } from "../../lib/cn.ts";
import { MoonIcon, PanelRightIcon, SidebarIcon, SunIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ConversationStage } from "./ConversationStage.tsx";
import { DiffInspector } from "./DiffInspector.tsx";
import { SettingsDialog } from "./SettingsDialog.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { StatusBar } from "./StatusBar.tsx";

export function Workbench() {
  const wb = useOmniWorkbench();
  const tts = useMastraTts(wb.client);
  const { startNewSession } = wb;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<"light" | "dark">("dark");
  const [externalDraft, setExternalDraft] = useState<{ text: string; seq: number } | null>(null);

  useEffect(() => {
    const saved = window.localStorage.getItem("matrix-web-theme");
    const initial: "light" | "dark" = saved === "light" ? "light" : "dark";
    setThemeMode(initial);
    document.documentElement.classList.toggle("dark", initial === "dark");
  }, []);

  // Desktop keeps the persistent rail; mobile starts with an unobstructed
  // conversation and presents both auxiliary panels as overlays.
  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const syncLayout = (matches: boolean) => {
      setSidebarOpen(matches);
      if (!matches) setInspectorOpen(false);
    };
    syncLayout(desktop.matches);
    const onChange = (event: MediaQueryListEvent) => syncLayout(event.matches);
    desktop.addEventListener("change", onChange);
    return () => desktop.removeEventListener("change", onChange);
  }, []);

  const closeSidebarOnMobile = useCallback(() => {
    if (!window.matchMedia("(min-width: 768px)").matches) setSidebarOpen(false);
  }, []);

  const toggleTheme = () => {
    setThemeMode((prev) => {
      const next: "light" | "dark" = prev === "dark" ? "light" : "dark";
      document.documentElement.classList.toggle("dark", next === "dark");
      window.localStorage.setItem("matrix-web-theme", next);
      return next;
    });
  };

  // All capability panels (memory / workflows / rag / network / mcp /
  // observability / logs) live in the settings dialog, so the right drawer
  // is now a pure Monaco DiffInspector for Code Mode changes.

  // Auto-open Monaco DiffInspector when a new diff arrives in Code Mode
  useEffect(() => {
    if (wb.mode === "code" && wb.sessionDiffs.length > 0) {
      setInspectorOpen(true);
    }
  }, [wb.mode, wb.sessionDiffs.length]);

  // Global keyboard shortcuts (⌘B sidebar, ⌘N new chat, ⌘⇧D diff inspector).
  // Deps are the stable action references — never the whole `wb` object, or
  // the listener would be re-bound on every workbench re-render.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (settingsOpen) setSettingsOpen(false);
        else if (inspectorOpen) setInspectorOpen(false);
        else if (!window.matchMedia("(min-width: 768px)").matches) setSidebarOpen(false);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        startNewSession();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setInspectorOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [inspectorOpen, settingsOpen, startNewSession]);

  const handleQuickPrompt = useCallback(
    async (prompt: string, targetMode?: InteractionMode) => {
      if (targetMode && targetMode !== wb.mode) {
        await wb.switchMode(targetMode);
      }
      await wb.sendMessage(prompt);
    },
    [wb.mode, wb.switchMode, wb.sendMessage],
  );

  const cloudConfigured = wb.health?.services.cloud?.configured ?? false;
  const cloudModel = wb.health?.services.cloud?.model;
  const mlxReady = wb.health?.services.mlxLocal.ok ?? false;

  const handleRecall = useCallback(
    async (index: number) => {
      const recalledText = await wb.recallMessage(index);
      if (recalledText !== null) {
        setExternalDraft({ text: recalledText, seq: Date.now() });
      }
    },
    [wb.recallMessage],
  );

  // Stable composer configuration + conversation callbacks. These flow into
  // ConversationStage → memo(Composer) / memo(rows), so their identities must
  // only change on real user-level events, never per streamed token.
  const composerProps = useMemo(
    () => ({
      mode: wb.mode,
      modelTier: wb.modelTier,
      localModels: wb.localModels,
      localModelId: wb.localModelId,
      workspacePath: wb.workspacePath,
      opencodeCommands: wb.opencodeCommands,
      opencodeSkills: wb.opencodeSkills,
      opencodeReferences: wb.opencodeReferences,
      chatSkills: wb.chatSkills,
      cloudConfigured,
      cloudModel,
      mlxReady,
      externalDraft,
      onSend: wb.sendMessage,
      onActivateSkill: wb.activateSkill,
      onFindFiles: wb.findOpenCodeFiles,
      onAbort: wb.abortGeneration,
      onSelectModel: wb.setModelSelection,
      onSelectWorkspace: wb.selectWorkspace,
      onListWorkspaces: wb.listWorkspaces,
      onPickWorkspace: wb.pickWorkspaceFolder,
    }),
    [
      wb.mode,
      wb.modelTier,
      wb.localModels,
      wb.localModelId,
      wb.workspacePath,
      wb.opencodeCommands,
      wb.opencodeSkills,
      wb.opencodeReferences,
      wb.chatSkills,
      cloudConfigured,
      cloudModel,
      mlxReady,
      externalDraft,
      wb.sendMessage,
      wb.activateSkill,
      wb.findOpenCodeFiles,
      wb.abortGeneration,
      wb.setModelSelection,
      wb.selectWorkspace,
      wb.listWorkspaces,
      wb.pickWorkspaceFolder,
    ],
  );

  const handleInspectDiff = useCallback(
    (diff: CodeDiffPayload) => {
      wb.inspectDiff(diff);
      setInspectorOpen(true);
    },
    [wb.inspectDiff],
  );

  const handleReplyForm = useCallback(
    (formId: string, answer: Record<string, string | number | boolean | string[]>) => {
      void wb.replyForm(formId, answer);
    },
    [wb.replyForm],
  );

  const handleCancelForm = useCallback(
    (formId: string) => {
      void wb.cancelForm(formId);
    },
    [wb.cancelForm],
  );

  const handleQuickPromptCb = useCallback(
    (prompt: string, targetMode?: InteractionMode) => {
      void handleQuickPrompt(prompt, targetMode);
    },
    [handleQuickPrompt],
  );

  const handleRecallMessage = useCallback(
    (idx: number) => {
      void handleRecall(idx);
    },
    [handleRecall],
  );

  const handleRegenerateMessage = useCallback(
    (idx: number) => {
      void wb.regenerateMessage(idx);
    },
    [wb.regenerateMessage],
  );

  const handleEditAndResend = useCallback(
    (idx: number, text: string) => {
      void wb.editAndResendMessage(idx, text);
    },
    [wb.editAndResendMessage],
  );

  const handleApprovalDecision = useCallback(
    (approvalId: string, decision: ApprovalDecision) => {
      void wb.replyApproval(approvalId, decision);
    },
    [wb.replyApproval],
  );

  return (
    <div className="workbench-shell relative flex w-full overflow-hidden bg-canvas text-ink">
      {/* Mobile scrim: tapping outside dismisses the history drawer. */}
      {sidebarOpen && (
        <button
          type="button"
          aria-label="关闭侧边栏"
          onClick={() => setSidebarOpen(false)}
          className="fixed inset-0 z-30 bg-black/45 backdrop-blur-[2px] md:hidden"
        />
      )}

      {/* Left Claude-Style History Rail */}
      {sidebarOpen && (
        <Sidebar
          mode={wb.mode}
          sessions={wb.sessions}
          activeSessionId={wb.activeSession?.id ?? null}
          connectionState={wb.connectionState}
          health={wb.health}
          mcpCount={wb.mcpTools.length}
          onSwitchMode={(m) => {
            void wb.switchMode(m);
            closeSidebarOnMobile();
          }}
          onNewSession={() => {
            wb.startNewSession();
            closeSidebarOnMobile();
          }}
          onSelectSession={(id) => {
            void wb.selectSession(id, "push");
            closeSidebarOnMobile();
          }}
          onRenameSession={wb.renameSession}
          onDeleteSession={wb.deleteSession}
          onCloseSidebar={() => setSidebarOpen(false)}
          onOpenSettings={() => setSettingsOpen(true)}
          onRefresh={() => void wb.refreshTelemetry()}
        />
      )}

      {/* Center Conversation Stage */}
      <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
        {/* Clean Minimalist Claude Top Header */}
        <header className="flex min-h-13 shrink-0 items-center justify-between gap-2 px-2.5 pt-[env(safe-area-inset-top)] sm:px-4">
          <div className="flex min-w-0 items-center gap-2">
            {!sidebarOpen && (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setSidebarOpen(true)}
                  title="展开侧边栏 (⌘B)"
                >
                  <SidebarIcon className="h-4 w-4" />
                </Button>
              </>
            )}

            {wb.activeSession ? (
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm font-medium text-ink">
                  {wb.activeSession.title}
                </span>
                <Badge variant={wb.mode === "code" ? "code" : "chat"}>
                  {wb.mode === "code" ? "Code" : "Chat"}
                </Badge>
              </div>
            ) : (
              <span className="font-mono text-xs tracking-widest text-ink-dim">
                {!sidebarOpen ? "MATRIX" : ""}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {/* Theme Toggle (Claude Warm Light <-> Warm Dark) */}
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              title={themeMode === "dark" ? "切换至亮色主题" : "切换至暗色主题"}
            >
              {themeMode === "dark" ? (
                <SunIcon className="h-4 w-4" />
              ) : (
                <MoonIcon className="h-4 w-4" />
              )}
            </Button>

            {/* Right Diff Inspector Toggle (Code Mode only) */}
            {wb.mode === "code" && (
              <Button
                variant={inspectorOpen ? "secondary" : "ghost"}
                size={wb.sessionDiffs.length > 0 ? "sm" : "icon"}
                onClick={() => setInspectorOpen((v) => !v)}
                title="切换右侧工作台面板 (⌘⇧D)"
              >
                <PanelRightIcon className="h-4 w-4" />
                {wb.sessionDiffs.length > 0 && (
                  <span className="font-mono text-[11px] text-amber">
                    {wb.sessionDiffs.length}
                  </span>
                )}
              </Button>
            )}
          </div>
        </header>

        {/* Conversation column: the only subtree subscribing to per-token
            stream state (transcript / isRunning / approvals / forms). */}
        <ConversationStage
          mode={wb.mode}
          composerProps={composerProps}
          onReplyForm={handleReplyForm}
          onCancelForm={handleCancelForm}
          onQuickPrompt={handleQuickPromptCb}
          onInspectDiff={handleInspectDiff}
          onRecallMessage={handleRecallMessage}
          onRegenerateMessage={handleRegenerateMessage}
          onEditAndResend={handleEditAndResend}
          onApprovalDecision={handleApprovalDecision}
          speakingMessageId={tts.speakingId}
          loadingTtsMessageId={tts.loadingId}
          onSpeakMessage={(id, text) => void tts.speak(id, text)}
        />

        {/* Fixed status bar: local MLX online state + resident memory. */}
        <StatusBar
          health={wb.health}
          onRefresh={() => void wb.refreshTelemetry()}
        />
      </main>

      {/* Right Monaco DiffEditor Inspector (Code Mode) */}
      {inspectorOpen && (
        <DiffInspector
          diffs={wb.sessionDiffs}
          selectedPath={wb.selectedDiffPath}
          themeMode={themeMode}
          onSelectPath={wb.setSelectedDiffPath}
          onClose={() => setInspectorOpen(false)}
        />
      )}

      {/* Settings Dialog: Memory / Workflows / Knowledge Base / Agent Network / MCP */}
      {settingsOpen && (
        <SettingsDialog
          client={wb.client}
          mode={wb.mode}
          mcpTools={wb.mcpTools}
          workspacePath={wb.workspacePath}
          modelTier={wb.modelTier}
          health={wb.health}
          onPickFolder={wb.pickWorkspaceFolder}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {/* Subtle Floating Toast */}
      {wb.toast && (
        <div
          className={cn(
            "pointer-events-none fixed inset-x-3 top-[calc(3.75rem+env(safe-area-inset-top))] z-[60] max-w-md rounded-xl border border-l-[3px] bg-surface px-3.5 py-2 text-xs text-ink shadow-xl sm:inset-x-auto sm:right-5 sm:top-15 sm:w-auto",
            wb.toast.tone === "error" && "border-crimson/40 border-l-crimson",
            wb.toast.tone === "warn" && "border-amber/40 border-l-amber",
            wb.toast.tone === "success" && "border-sage/40 border-l-sage",
            wb.toast.tone === "info" && "border-border border-l-terracotta",
          )}
        >
          {wb.toast.text}
        </div>
      )}
    </div>
  );
}
