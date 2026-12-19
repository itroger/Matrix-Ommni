import type { ApprovalDecision, CodeDiffPayload } from "@matrix-agent/shared-types";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useMastraTts } from "../../hooks/use-mastra-voice.ts";
import { useOmniWorkbench } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import { MoonIcon, PanelRightIcon, SearchIcon, SidebarIcon, SunIcon } from "../icons.tsx";
import { Button } from "../ui/button.tsx";
import { ConversationStage } from "./ConversationStage.tsx";
import { HistorySearchDialog } from "./HistorySearchDialog.tsx";
import { Sidebar } from "./Sidebar.tsx";

const DiffInspector = lazy(() =>
  import("./DiffInspector.tsx").then((m) => ({ default: m.DiffInspector })),
);
const SettingsDialog = lazy(() =>
  import("./SettingsDialog.tsx").then((m) => ({ default: m.SettingsDialog })),
);

export function Workbench() {
  const wb = useOmniWorkbench();
  const tts = useMastraTts(wb.client);
  const { startNewSession } = wb;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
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
    if (wb.sessionDiffs.length > 0) {
      setInspectorOpen(true);
    }
  }, [wb.sessionDiffs.length]);

  // Global keyboard shortcuts (⌘B sidebar, ⌘N new chat, ⌘⇧D diff inspector).
  // Deps are the stable action references — never the whole `wb` object, or
  // the listener would be re-bound on every workbench re-render.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (searchOpen) setSearchOpen(false);
        else if (settingsOpen) setSettingsOpen(false);
        else if (inspectorOpen) setInspectorOpen(false);
        else if (!window.matchMedia("(min-width: 768px)").matches) setSidebarOpen(false);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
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
  }, [inspectorOpen, searchOpen, settingsOpen, startNewSession]);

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
      client: wb.client,
      modelTier: wb.modelTier,
      localModels: wb.localModels,
      localModelId: wb.localModelId,
      workspacePath: wb.workspacePath,
      projectCommands: wb.projectCommands,
      projectSkills: wb.projectSkills,
      projectReferences: wb.projectReferences,
      chatSkills: wb.chatSkills,
      pendingApprovals: wb.pendingApprovals,
      cloudConfigured,
      cloudModel,
      mlxReady,
      externalDraft,
      onSend: wb.sendMessage,
      onFindFiles: wb.findProjectFiles,
      onAbort: wb.abortGeneration,
      onSelectModel: wb.setModelSelection,
      onSelectWorkspace: wb.selectWorkspace,
      onListWorkspaces: wb.listWorkspaces,
      onPickWorkspace: wb.pickWorkspaceFolder,
    }),
    [
      wb.client,
      wb.modelTier,
      wb.localModels,
      wb.localModelId,
      wb.workspacePath,
      wb.projectCommands,
      wb.projectSkills,
      wb.projectReferences,
      wb.chatSkills,
      wb.pendingApprovals,
      cloudConfigured,
      cloudModel,
      mlxReady,
      externalDraft,
      wb.sendMessage,
      wb.findProjectFiles,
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
    (prompt: string) => {
      void wb.sendMessage(prompt);
    },
    [wb.sendMessage],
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

  const handleRetryFailedMessage = useCallback(
    (idx: number) => {
      void wb.retryFailedMessage(idx);
    },
    [wb.retryFailedMessage],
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
          sessions={wb.sessions}
          activeSessionId={wb.activeSession?.id ?? null}
          connectionState={wb.connectionState}
          health={wb.health}
          mcpCount={wb.mcpTools.length}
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
          onOpenSearch={() => setSearchOpen(true)}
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
                  onClick={() => setSearchOpen(true)}
                  title="搜索历史对话 (⌘K)"
                >
                  <SearchIcon className="h-4 w-4" />
                </Button>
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
            {wb.sessionDiffs.length > 0 && (
              <Button
                variant={inspectorOpen ? "secondary" : "ghost"}
                size={wb.sessionDiffs.length > 0 ? "sm" : "icon"}
                onClick={() => setInspectorOpen((v) => !v)}
                title="切换右侧工作台面板 (⌘⇧D)"
              >
                <PanelRightIcon className="h-4 w-4" />
                {wb.sessionDiffs.length > 0 && (
                  <span className="font-mono text-[11px] text-amber">{wb.sessionDiffs.length}</span>
                )}
              </Button>
            )}
          </div>
        </header>

        {/* Conversation column: the only subtree subscribing to per-token
            stream state (transcript / isRunning / approvals / forms). */}
        <ConversationStage
          composerProps={composerProps}
          onReplyForm={handleReplyForm}
          onCancelForm={handleCancelForm}
          onQuickPrompt={handleQuickPromptCb}
          onInspectDiff={handleInspectDiff}
          onRecallMessage={handleRecallMessage}
          onRegenerateMessage={handleRegenerateMessage}
          onRetryFailedMessage={handleRetryFailedMessage}
          onEditAndResend={handleEditAndResend}
          onApprovalDecision={handleApprovalDecision}
          pendingApprovals={wb.pendingApprovals}
          speakingMessageId={tts.speakingId}
          loadingTtsMessageId={tts.loadingId}
          onSpeakMessage={(id, text) => void tts.speak(id, text)}
        />
      </main>

      {/* Right Monaco DiffEditor Inspector (Code Mode, lazy-loaded on demand) */}
      {inspectorOpen && (
        <Suspense fallback={null}>
          <DiffInspector
            diffs={wb.sessionDiffs}
            selectedPath={wb.selectedDiffPath}
            themeMode={themeMode}
            onSelectPath={wb.setSelectedDiffPath}
            onClose={() => setInspectorOpen(false)}
          />
        </Suspense>
      )}

      {/* History Search Dialog */}
      {searchOpen && (
        <HistorySearchDialog
          sessions={wb.sessions}
          activeSessionId={wb.activeSession?.id ?? null}
          onSelectSession={(id) => {
            void wb.selectSession(id, "push");
            closeSidebarOnMobile();
          }}
          onClose={() => setSearchOpen(false)}
        />
      )}

      {/* Settings Dialog: lazy-loaded on demand so admin panels stay out of first paint */}
      {settingsOpen && (
        <Suspense fallback={null}>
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
        </Suspense>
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
