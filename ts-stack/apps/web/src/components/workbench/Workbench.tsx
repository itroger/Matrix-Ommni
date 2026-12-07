"use client";

import type { ApprovalDecision, CodeDiffPayload, InteractionMode } from "@matrix-agent/shared-types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useOmniWorkbench } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import { MoonIcon, PanelRightIcon, PlusIcon, SidebarIcon, SunIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ConversationStage } from "./ConversationStage.tsx";
import { DiffInspector, type InspectorTab } from "./DiffInspector.tsx";
import { Sidebar } from "./Sidebar.tsx";

export function Workbench() {
  const wb = useOmniWorkbench();
  const { startNewSession } = wb;
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("memory");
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

  // Keep inspector tabs strictly aligned with Chat (Mastra) vs Code (OpenCode)
  useEffect(() => {
    if (wb.mode === "code") {
      setInspectorTab((prev) => {
        if (
          prev === "memory" ||
          prev === "workflows" ||
          prev === "rag" ||
          prev === "network" ||
          prev === "observability"
        ) {
          setInspectorOpen(false);
          return "diff";
        }
        return prev;
      });
    } else {
      setInspectorTab((prev) => {
        if (prev === "diff") {
          setInspectorOpen(false);
          return "memory";
        }
        return prev;
      });
    }
  }, [wb.mode]);

  // Auto-open Monaco DiffInspector when a new diff arrives in Code Mode
  useEffect(() => {
    if (wb.mode === "code" && wb.sessionDiffs.length > 0) {
      setInspectorTab("diff");
      setInspectorOpen(true);
    }
  }, [wb.mode, wb.sessionDiffs.length]);

  const openInspectorTab = (tab: InspectorTab) => {
    if (inspectorOpen && inspectorTab === tab) {
      setInspectorOpen(false);
    } else {
      setInspectorTab(tab);
      setInspectorOpen(true);
    }
  };

  // Global keyboard shortcuts (⌘B sidebar, ⌘N new chat, ⌘⇧D diff inspector).
  // Deps are the stable action references — never the whole `wb` object, or
  // the listener would be re-bound on every workbench re-render.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (inspectorOpen) setInspectorOpen(false);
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
  }, [inspectorOpen, startNewSession]);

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
  const cloudProvider = wb.health?.services.cloud?.provider;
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
      cloudModels: wb.cloudModels,
      cloudModelId: wb.cloudModelId,
      workspacePath: wb.workspacePath,
      cloudConfigured,
      cloudModel,
      cloudProvider,
      mlxReady,
      externalDraft,
      onSend: wb.sendMessage,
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
      wb.cloudModels,
      wb.cloudModelId,
      wb.workspacePath,
      cloudConfigured,
      cloudModel,
      cloudProvider,
      mlxReady,
      externalDraft,
      wb.sendMessage,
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
      setInspectorTab("diff");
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
            void wb.selectSession(id);
            closeSidebarOnMobile();
          }}
          onRenameSession={wb.renameSession}
          onDeleteSession={wb.deleteSession}
          onCloseSidebar={() => setSidebarOpen(false)}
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
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={wb.startNewSession}
                  title="新建对话 (⌘N)"
                >
                  <PlusIcon className="h-4 w-4" />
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
            {/* Mastra Native Capabilities Quick Access (Chat Mode only) */}
            {wb.mode === "chat" && (
              <div className="hidden items-center gap-0.5 rounded-lg border border-border bg-surface/60 p-0.5 sm:flex">
                {(
                  [
                    { id: "memory", label: "记忆" },
                    { id: "workflows", label: "工作流" },
                    { id: "rag", label: "知识库" },
                    { id: "network", label: "协作" },
                    { id: "observability", label: "观测" },
                  ] as const
                ).map((item) => {
                  const active = inspectorOpen && inspectorTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openInspectorTab(item.id)}
                      className={cn(
                        "rounded-md px-2 py-1 text-xs font-medium transition-colors cursor-pointer",
                        active
                          ? "bg-canvas text-ink shadow-xs"
                          : "text-ink-dim hover:text-ink",
                      )}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>
            )}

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

            {/* Right Mastra / Diff / MCP Inspector Toggle */}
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
        />
      </main>

      {/* Right Mastra (Chat Mode) or Monaco DiffEditor / MCP (Code Mode) Inspector */}
      {inspectorOpen && (
        <DiffInspector
          client={wb.client}
          mode={wb.mode}
          workspacePath={wb.workspacePath}
          modelTier={wb.modelTier}
          activeTab={inspectorTab}
          onChangeTab={setInspectorTab}
          diffs={wb.sessionDiffs}
          selectedPath={wb.selectedDiffPath}
          mcpTools={wb.mcpTools}
          themeMode={themeMode}
          onSelectPath={wb.setSelectedDiffPath}
          onPickFolder={wb.pickWorkspaceFolder}
          onClose={() => setInspectorOpen(false)}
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
