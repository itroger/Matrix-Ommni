"use client";

import type { InteractionMode, ModelTier } from "@matrix-agent/shared-types";
import { useEffect, useState } from "react";
import { useOmniWorkbench } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import { MoonIcon, PanelRightIcon, SidebarIcon, SunIcon } from "../icons.tsx";
import { Button } from "../ui/button.tsx";
import { ApprovalBanner } from "./ApprovalBanner.tsx";
import { Composer } from "./Composer.tsx";
import { DiffInspector } from "./DiffInspector.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TranscriptView } from "./TranscriptView.tsx";

const TIER_OPTIONS: Array<{ value: ModelTier; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "local", label: "Local MLX" },
  { value: "cloud-fast", label: "deepseek-v4.1-flash-1017" },
];

export function Workbench() {
  const wb = useOmniWorkbench();
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [themeMode, setThemeMode] = useState<"light" | "dark">("dark");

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

  // Auto-open Monaco DiffInspector when a new diff arrives in Code Mode
  useEffect(() => {
    if (wb.sessionDiffs.length > 0) {
      setInspectorOpen(true);
    }
  }, [wb.sessionDiffs.length]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        setInspectorOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleQuickPrompt = async (prompt: string, targetMode?: InteractionMode) => {
    if (targetMode && targetMode !== wb.mode) {
      await wb.switchMode(targetMode);
    }
    await wb.sendMessage(prompt);
  };

  return (
    <div className="relative flex h-screen w-screen overflow-hidden bg-canvas text-ink">
      {/* Left Collapsible Session Sidebar */}
      {sidebarOpen && (
        <Sidebar
          sessions={wb.sessions}
          activeSessionId={wb.activeSession?.id ?? null}
          connectionState={wb.connectionState}
          health={wb.health}
          mcpCount={wb.mcpTools.length}
          onNewSession={wb.startNewSession}
          onSelectSession={(id) => void wb.selectSession(id)}
          onRefresh={() => void wb.refreshTelemetry()}
        />
      )}

      {/* Center Conversation Stage */}
      <main className="flex min-w-0 flex-1 flex-col bg-canvas">
        {/* Top Bar */}
        <header className="flex h-13 shrink-0 items-center justify-between border-b border-border px-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setSidebarOpen((v) => !v)}
              title="Toggle sidebar (⌘B)"
            >
              <SidebarIcon className="h-4 w-4" />
            </Button>

            <span className="truncate text-sm font-medium text-ink">
              {wb.activeSession?.title ?? "New Session"}
            </span>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {/* Segmented Mode Switcher: Chat | Code */}
            <div className="flex items-center rounded-lg border border-border bg-sidebar p-0.5">
              <button
                type="button"
                onClick={() => void wb.switchMode("chat")}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                  wb.mode === "chat"
                    ? "bg-terracotta/20 text-terracotta"
                    : "text-ink-dim hover:text-ink-muted",
                )}
              >
                Chat
              </button>
              <button
                type="button"
                onClick={() => void wb.switchMode("code")}
                className={cn(
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
                  wb.mode === "code"
                    ? "bg-amber/20 text-amber"
                    : "text-ink-dim hover:text-ink-muted",
                )}
              >
                Code
              </button>
            </div>

            {/* Model Tier Selector */}
            <select
              aria-label="Model tier"
              value={wb.modelTier}
              onChange={(e) => wb.setModelTier(e.target.value as ModelTier)}
              className="h-8 rounded-lg border border-border bg-surface px-2.5 font-mono text-xs text-ink-muted focus:border-terracotta focus:outline-none cursor-pointer"
            >
              {TIER_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value} className="bg-sidebar text-ink">
                  {opt.label}
                </option>
              ))}
            </select>

            {/* Theme Toggle (Claude Warm Light <-> Warm Dark) */}
            <Button
              variant="ghost"
              size="icon"
              onClick={toggleTheme}
              title={themeMode === "dark" ? "Switch to Light theme" : "Switch to Dark theme"}
            >
              {themeMode === "dark" ? (
                <SunIcon className="h-4 w-4" />
              ) : (
                <MoonIcon className="h-4 w-4" />
              )}
            </Button>

            {/* Right Monaco Diff & MCP Inspector Toggle */}
            <Button
              variant={inspectorOpen ? "secondary" : "ghost"}
              size="icon"
              onClick={() => setInspectorOpen((v) => !v)}
              title="Toggle Diff & MCP Inspector (⌘⇧D)"
            >
              <PanelRightIcon className="h-4 w-4" />
            </Button>
          </div>
        </header>

        {/* Streaming Transcript */}
        <TranscriptView
          entries={wb.transcript}
          mode={wb.mode}
          onQuickPrompt={(prompt, targetMode) => void handleQuickPrompt(prompt, targetMode)}
          onInspectDiff={(diff) => {
            wb.setSelectedDiffPath(diff.filePath);
            setInspectorOpen(true);
          }}
        />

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

        {/* Warm Elevated Prompt Composer */}
        <Composer
          mode={wb.mode}
          modelTier={wb.modelTier}
          cloudConfigured={wb.health?.services.cloudGateway?.configured ?? false}
          isRunning={wb.isRunning}
          liveTps={wb.liveTps}
          disabled={wb.pendingApprovals.length > 0}
          onSend={wb.sendMessage}
          onAbort={wb.abortGeneration}
          onToggleMode={() => wb.switchMode(wb.mode === "chat" ? "code" : "chat")}
        />
      </main>

      {/* Right Monaco DiffEditor & MCP Inspector */}
      {inspectorOpen && (
        <DiffInspector
          diffs={wb.sessionDiffs}
          selectedPath={wb.selectedDiffPath}
          mcpTools={wb.mcpTools}
          themeMode={themeMode}
          onSelectPath={wb.setSelectedDiffPath}
          onClose={() => setInspectorOpen(false)}
        />
      )}

      {/* Subtle Floating Toast */}
      {wb.toast && (
        <div
          className={cn(
            "pointer-events-none fixed right-5 top-16 z-50 rounded-lg border border-l-[3px] bg-surface px-3.5 py-2 text-xs text-ink shadow-xl",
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
