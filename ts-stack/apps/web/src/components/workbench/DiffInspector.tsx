"use client";

import type { MCPToolSummary, OmniClient, OpenCodeMCPServer } from "@matrix-agent/client-sdk";
import type { CodeDiffPayload, InteractionMode } from "@matrix-agent/shared-types";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { DiffIcon, TerminalIcon, XIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";
import {
  LogsPanel,
  MemoryPanel,
  NetworkPanel,
  ObservabilityPanel,
  RagPanel,
  WorkflowsPanel,
} from "./MastraPanels.tsx";

const MonacoDiffEditor = dynamic(
  () => import("@monaco-editor/react").then((mod) => mod.DiffEditor),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-full items-center justify-center font-mono text-xs text-ink-dim">
        Loading Monaco DiffEditor...
      </div>
    ),
  },
);

function detectLanguage(filePath: string, explicit?: string): string {
  if (explicit) return explicit;
  const ext = filePath.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "ts":
    case "tsx":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
      return "javascript";
    case "swift":
      return "swift";
    case "py":
      return "python";
    case "sql":
      return "sql";
    case "json":
      return "json";
    case "css":
      return "css";
    case "md":
      return "markdown";
    case "sh":
      return "shell";
    default:
      return "plaintext";
  }
}

function countDiff(diff: CodeDiffPayload): { add: number; del: number } {
  if (
    typeof diff.additions === "number" &&
    typeof diff.deletions === "number"
  ) {
    return { add: diff.additions, del: diff.deletions };
  }
  let add = 0;
  let del = 0;
  for (const line of diff.unifiedDiff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) add += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) del += 1;
  }
  return { add, del };
}

/**
 * OpenCode's session diff only exposes a unified patch (no before/after
 * contents), so Monaco would show two empty editors. Render the patch itself
 * instead of pretending the file is empty.
 */
function UnifiedPatchView({ patch, filePath }: { patch: string; filePath: string }) {
  const lines = patch.split("\n");
  if (lines.length === 0 || !patch.trim()) {
    return (
      <div className="flex flex-1 items-center justify-center px-6 text-center font-mono text-xs text-ink-dim">
        No patch content for {filePath}
      </div>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto bg-canvas px-3 py-2 font-mono text-[12px] leading-[1.55]">
      {lines.map((line, index) => {
        const added = line.startsWith("+") && !line.startsWith("+++");
        const removed = line.startsWith("-") && !line.startsWith("---");
        const hunk = line.startsWith("@@");
        const header = line.startsWith("+++") || line.startsWith("---");
        return (
          <div
            key={`${index}-${line.slice(0, 24)}`}
            className={cn(
              "whitespace-pre-wrap break-all",
              added && "bg-sage/10 text-sage",
              removed && "bg-crimson/10 text-crimson",
              hunk && "mt-1 text-ink-muted",
              header && "text-ink-dim",
            )}
          >
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

function CodeMcpPanel({
  client,
  workspacePath,
}: {
  client: OmniClient;
  workspacePath: string;
}) {
  const [servers, setServers] = useState<OpenCodeMCPServer[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void client
      .listOpenCodeMCP(workspacePath || undefined)
      .then((next) => {
        if (!cancelled) setServers(next);
      })
      .catch(() => {
        if (!cancelled) setServers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [client, workspacePath]);

  if (servers === null) {
    return (
      <div className="flex-1 p-3 font-mono text-xs text-ink-dim">
        Loading OpenCode MCP servers...
      </div>
    );
  }

  if (servers.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
        <TerminalIcon className="h-6 w-6 text-ink-dim" />
        <p className="text-xs font-medium text-ink-muted">No OpenCode MCP servers</p>
        <p className="max-w-xs text-xs text-ink-dim">
          Code mode uses OpenCode's MCP configuration, not the Matrix Chat MCP registry.
        </p>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto p-3">
      <div className="flex flex-col gap-2">
        {servers.map((server) => (
          <div
            key={server.name}
            className="rounded-lg border border-border bg-surface/70 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-xs font-semibold text-ink">
                {server.title || server.name}
              </span>
              <Badge
                variant={
                  server.status === "connected"
                    ? "success"
                    : server.status === "failed" || server.status === "needs_auth"
                      ? "danger"
                      : "warning"
                }
              >
                {server.status}
              </Badge>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-ink-dim">{server.name}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

export type InspectorTab =
  | "memory"
  | "workflows"
  | "rag"
  | "network"
  | "observability"
  | "logs"
  | "diff"
  | "mcp";

export interface DiffInspectorProps {
  client: OmniClient;
  mode: InteractionMode;
  workspacePath: string;
  modelTier: string;
  activeTab: InspectorTab;
  onChangeTab: (tab: InspectorTab) => void;
  diffs: CodeDiffPayload[];
  selectedPath: string | null;
  mcpTools: MCPToolSummary[];
  themeMode: "light" | "dark";
  onSelectPath: (path: string) => void;
  onPickFolder: () => Promise<{ path: string | null; cancelled: boolean }>;
  onClose: () => void;
}

export function DiffInspector({
  client,
  mode,
  workspacePath,
  modelTier,
  activeTab: tab,
  onChangeTab: setTab,
  diffs,
  selectedPath,
  mcpTools,
  themeMode,
  onSelectPath,
  onPickFolder,
  onClose,
}: DiffInspectorProps) {
  const [sideBySide, setSideBySide] = useState(true);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const syncDiffLayout = (matches: boolean) => setSideBySide(matches);
    syncDiffLayout(desktop.matches);
    const onChange = (event: MediaQueryListEvent) => syncDiffLayout(event.matches);
    desktop.addEventListener("change", onChange);
    return () => desktop.removeEventListener("change", onChange);
  }, []);

  const activeDiff = useMemo(
    () => diffs.find((d) => d.filePath === selectedPath) ?? diffs[0] ?? null,
    [diffs, selectedPath],
  );
  const hasSideContent = Boolean(
    activeDiff &&
      (activeDiff.originalContent.length > 0 || activeDiff.modifiedContent.length > 0),
  );

  const tabItems: Array<{ id: InspectorTab; label: string }> =
    mode === "chat"
      ? [
          { id: "memory", label: "记忆" },
          { id: "workflows", label: "工作流" },
          { id: "rag", label: "知识库" },
          { id: "network", label: "协作" },
          { id: "observability", label: "观测" },
          { id: "logs", label: "日志" },
          { id: "mcp", label: `MCP (${mcpTools.length})` },
        ]
      : [
          { id: "diff", label: `Diff (${diffs.length})` },
          { id: "mcp", label: `MCP (${mcpTools.length})` },
        ];

  return (
    <section className="fixed inset-0 z-50 flex h-full w-full min-w-0 shrink-0 flex-col border-l border-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:static md:z-auto md:h-full md:w-[44%] md:min-w-[400px] md:max-w-[760px]">
      {/* Inspector Header */}
      <div className="flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-border px-3 pt-[env(safe-area-inset-top)]">
        <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto rounded-lg border border-border bg-canvas p-0.5">
          {tabItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setTab(item.id)}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors cursor-pointer",
                tab === item.id
                  ? "bg-surface text-ink"
                  : "text-ink-dim hover:text-ink-muted",
              )}
            >
              {item.id === "diff" && <DiffIcon className="h-3 w-3" />}
              {item.id === "mcp" && <TerminalIcon className="h-3 w-3" />}
              <span>{item.label}</span>
            </button>
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {tab === "diff" && activeDiff && hasSideContent && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setSideBySide((v) => !v)}
            >
              {sideBySide ? "Split" : "Inline"}
            </Button>
          )}
          <Button variant="ghost" size="icon" onClick={onClose} title="关闭右侧面板">
            <XIcon className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {tab === "memory" ? (
        <MemoryPanel client={client} />
      ) : tab === "workflows" ? (
        <WorkflowsPanel
          client={client}
          workspacePath={workspacePath}
          modelTier={modelTier}
        />
      ) : tab === "rag" ? (
        <RagPanel client={client} onPickFolder={onPickFolder} />
      ) : tab === "network" ? (
        <NetworkPanel client={client} modelTier={modelTier} />
      ) : tab === "observability" ? (
        <ObservabilityPanel client={client} />
      ) : tab === "logs" ? (
        <LogsPanel client={client} />
      ) : tab === "diff" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {diffs.length > 0 && (
            <div className="flex items-center gap-1 overflow-x-auto border-b border-border bg-canvas/60 px-2 py-1.5">
              {diffs.map((d) => {
                const stats = countDiff(d);
                const active = activeDiff?.filePath === d.filePath;
                const basename = d.filePath.split("/").pop() ?? d.filePath;
                return (
                  <button
                    key={d.filePath}
                    type="button"
                    onClick={() => onSelectPath(d.filePath)}
                    className={cn(
                      "flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors cursor-pointer",
                      active
                        ? "border-amber/40 bg-surface text-ink"
                        : "border-transparent text-ink-dim hover:bg-surface-hover hover:text-ink-muted",
                    )}
                  >
                    <span>{basename}</span>
                    <span className="text-sage">+{stats.add}</span>
                    <span className="text-crimson">-{stats.del}</span>
                  </button>
                );
              })}
            </div>
          )}

          {activeDiff ? (
            !hasSideContent ? (
              <UnifiedPatchView patch={activeDiff.unifiedDiff} filePath={activeDiff.filePath} />
            ) : (
            <div className="relative min-h-0 flex-1 bg-canvas">
              <MonacoDiffEditor
                original={activeDiff.originalContent}
                modified={activeDiff.modifiedContent}
                language={detectLanguage(activeDiff.filePath, activeDiff.language)}
                theme={themeMode === "light" ? "claude-warm-light" : "claude-warm-dark"}
                beforeMount={(monaco) => {
                  monaco.editor.defineTheme("claude-warm-dark", {
                    base: "vs-dark",
                    inherit: true,
                    rules: [],
                    colors: {
                      "editor.background": "#1A1916",
                      "editor.foreground": "#ECE7DF",
                      "editorGutter.background": "#141311",
                      "editorLineNumber.foreground": "#6A635B",
                      "editorLineNumber.activeForeground": "#D97757",
                      "diffEditor.insertedTextBackground": "#6FAF7B24",
                      "diffEditor.removedTextBackground": "#D96B6B24",
                      "diffEditor.insertedLineBackground": "#6FAF7B18",
                      "diffEditor.removedLineBackground": "#D96B6B18",
                    },
                  });
                  monaco.editor.defineTheme("claude-warm-light", {
                    base: "vs",
                    inherit: true,
                    rules: [],
                    colors: {
                      "editor.background": "#FAF8F4",
                      "editor.foreground": "#1E1D1A",
                      "editorGutter.background": "#F2EFE9",
                      "editorLineNumber.foreground": "#9A9389",
                      "editorLineNumber.activeForeground": "#C86242",
                      "diffEditor.insertedTextBackground": "#3D8B5222",
                      "diffEditor.removedTextBackground": "#C4484822",
                      "diffEditor.insertedLineBackground": "#3D8B5214",
                      "diffEditor.removedLineBackground": "#C4484814",
                    },
                  });
                }}
                options={{
                  readOnly: true,
                  renderSideBySide: sideBySide,
                  minimap: { enabled: false },
                  fontSize: 12.5,
                  fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
                  scrollBeyondLastLine: false,
                  automaticLayout: true,
                  padding: { top: 12, bottom: 12 },
                }}
              />
            </div>
            )
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
              <DiffIcon className="h-6 w-6 text-ink-dim" />
              <p className="text-xs font-medium text-ink-muted">No active diffs yet</p>
              <p className="max-w-xs text-xs text-ink-dim">
                Code Mode file changes appear here. OpenCode provides a unified patch, rendered directly when
                before/after contents are unavailable.
              </p>
            </div>
          )}
        </div>
      ) : mode === "code" ? (
        <CodeMcpPanel client={client} workspacePath={workspacePath} />
      ) : (
        <div className="flex-1 overflow-y-auto p-3">
          <div className="flex flex-col gap-2">
            {mcpTools.map((tool) => (
              <div
                key={tool.name}
                className="rounded-lg border border-border bg-surface/70 p-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-xs font-semibold text-ink">
                    {tool.name}
                  </span>
                  <Badge
                    variant={
                      tool.riskLevel === "high" || tool.riskLevel === "critical"
                        ? "danger"
                        : tool.riskLevel === "medium"
                          ? "warning"
                          : "success"
                    }
                  >
                    {tool.riskLevel}
                  </Badge>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-ink-dim">
                  {tool.description}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
