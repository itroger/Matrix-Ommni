"use client";

import type { InteractionMode } from "@matrix-agent/shared-types";
import { useEffect, useState } from "react";
import { useOmniWorkbench } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import { MoonIcon, PanelRightIcon, PlusIcon, SidebarIcon, SunIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import { ApprovalBanner } from "./ApprovalBanner.tsx";
import { Composer } from "./Composer.tsx";
import { DiffInspector, type InspectorTab } from "./DiffInspector.tsx";
import { FormBanner } from "./FormBanner.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TranscriptView } from "./TranscriptView.tsx";

export function Workbench() {
  const wb = useOmniWorkbench();
  const [sidebarOpen, setSidebarOpen] = useState(true);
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

  // Global keyboard shortcuts (⌘B sidebar, ⌘N new chat, ⌘⇧D diff inspector)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        wb.startNewSession();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setInspectorOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [wb]);

  const handleQuickPrompt = async (prompt: string, targetMode?: InteractionMode) => {
    if (targetMode && targetMode !== wb.mode) {
      await wb.switchMode(targetMode);
    }
    await wb.sendMessage(prompt);
  };

  const isEmpty = wb.transcript.length === 0;
  const cloudConfigured = wb.health?.services.cloud?.configured ?? false;
  const cloudModel = wb.health?.services.cloud?.model;
  const mlxReady = wb.health?.services.mlxLocal.ok ?? false;

  const handleRecall = async (index: number) => {
    const recalledText = await wb.recallMessage(index);
    if (recalledText !== null) {
      setExternalDraft({ text: recalledText, seq: Date.now() });
    }
  };

  const renderComposer = (variant: "hero" | "docked") => (
    <Composer
      variant={variant}
      mode={wb.mode}
      modelTier={wb.modelTier}
      localModels={wb.localModels}
      localModelId={wb.localModelId}
      workspacePath={wb.workspacePath}
      cloudConfigured={cloudConfigured}
      cloudModel={cloudModel}
      mlxReady={mlxReady}
      isRunning={wb.isRunning}
      liveTps={wb.liveTps}
      disabled={wb.pendingApprovals.length > 0 || wb.pendingForms.length > 0}
      externalDraft={externalDraft}
      onSend={wb.sendMessage}
      onAbort={wb.abortGeneration}
      onSelectModel={wb.setModelSelection}
      onSelectWorkspace={wb.selectWorkspace}
      onListWorkspaces={wb.listWorkspaces}
      onPickWorkspace={wb.pickWorkspaceFolder}
    />
  );

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-canvas text-ink">
      {/* Left Claude-Style History Rail */}
      {sidebarOpen && (
        <Sidebar
          mode={wb.mode}
          sessions={wb.sessions}
          activeSessionId={wb.activeSession?.id ?? null}
          connectionState={wb.connectionState}
          health={wb.health}
          mcpCount={wb.mcpTools.length}
          onSwitchMode={(m) => void wb.switchMode(m)}
          onNewSession={wb.startNewSession}
          onSelectSession={(id) => void wb.selectSession(id)}
          onRenameSession={wb.renameSession}
          onDeleteSession={wb.deleteSession}
          onCloseSidebar={() => setSidebarOpen(false)}
          onRefresh={() => void wb.refreshTelemetry()}
        />
      )}

      {/* Center Conversation Stage */}
      <main className="flex min-w-0 flex-1 flex-col bg-canvas">
        {/* Clean Minimalist Claude Top Header */}
        <header className="flex h-13 shrink-0 items-center justify-between px-4">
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

        {/* Streaming Transcript (with centered Hero Composer when empty) */}
        <TranscriptView
          entries={wb.transcript}
          mode={wb.mode}
          isRunning={wb.isRunning}
          heroComposer={isEmpty ? renderComposer("hero") : undefined}
          onQuickPrompt={(prompt, targetMode) => void handleQuickPrompt(prompt, targetMode)}
          onInspectDiff={(diff) => {
            wb.inspectDiff(diff);
            setInspectorTab("diff");
            setInspectorOpen(true);
          }}
          onRecallMessage={(idx) => void handleRecall(idx)}
          onRegenerateMessage={(idx) => void wb.regenerateMessage(idx)}
          onEditAndResend={(idx, text) => void wb.editAndResendMessage(idx, text)}
        />

        {/* OpenCode Question / Form gate */}
        {wb.pendingForms.length > 0 && (
          <div className="px-4">
            <FormBanner
              form={wb.pendingForms[0]!}
              onReply={(formId, answer) => void wb.replyForm(formId, answer)}
              onCancel={(formId) => void wb.cancelForm(formId)}
            />
          </div>
        )}

        {/* High-Risk Permission Approval Gate */}
        {wb.pendingApprovals.length > 0 && (
          <div className="px-4">
            <ApprovalBanner
              request={wb.pendingApprovals[0]!}
              queueCount={wb.pendingApprovals.length}
              onDecision={(id, decision) => void wb.replyApproval(id, decision)}
            />
          </div>
        )}

        {/* Docked Bottom Composer (shown once conversation has started) */}
        {!isEmpty && renderComposer("docked")}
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
            "pointer-events-none fixed right-5 top-15 z-50 rounded-xl border border-l-[3px] bg-surface px-3.5 py-2 text-xs text-ink shadow-xl",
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
