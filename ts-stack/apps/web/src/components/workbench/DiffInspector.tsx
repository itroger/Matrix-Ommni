"use client";

import type { MCPToolSummary } from "@matrix-agent/client-sdk";
import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import dynamic from "next/dynamic";
import { useMemo, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { DiffIcon, TerminalIcon, XIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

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

function countDiff(unifiedDiff: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const line of unifiedDiff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) add += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) del += 1;
  }
  return { add, del };
}

export interface DiffInspectorProps {
  diffs: CodeDiffPayload[];
  selectedPath: string | null;
  mcpTools: MCPToolSummary[];
  themeMode: "light" | "dark";
  onSelectPath: (path: string) => void;
  onClose: () => void;
}

export function DiffInspector({
  diffs,
  selectedPath,
  mcpTools,
  themeMode,
  onSelectPath,
  onClose,
}: DiffInspectorProps) {
  const [tab, setTab] = useState<"diff" | "mcp">("diff");
  const [sideBySide, setSideBySide] = useState(true);

  const activeDiff = useMemo(
    () => diffs.find((d) => d.filePath === selectedPath) ?? diffs[0] ?? null,
    [diffs, selectedPath],
  );

  return (
    <section className="flex h-full w-[44%] min-w-[380px] max-w-[760px] shrink-0 flex-col border-l border-border bg-sidebar">
      {/* Inspector Header */}
      <div className="flex h-13 items-center justify-between border-b border-border px-3">
        <div className="flex items-center gap-1 rounded-lg border border-border bg-canvas p-0.5">
          <button
            type="button"
            onClick={() => setTab("diff")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
              tab === "diff"
                ? "bg-surface text-ink"
                : "text-ink-dim hover:text-ink-muted",
            )}
          >
            <DiffIcon className="h-3.5 w-3.5" />
            <span>Diff ({diffs.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setTab("mcp")}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors cursor-pointer",
              tab === "mcp"
                ? "bg-surface text-ink"
                : "text-ink-dim hover:text-ink-muted",
            )}
          >
            <TerminalIcon className="h-3.5 w-3.5" />
            <span>MCP ({mcpTools.length})</span>
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          {tab === "diff" && activeDiff && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => setSideBySide((v) => !v)}
            >
              {sideBySide ? "Split" : "Inline"}
            </Button>
          )}
          <Button variant="ghost" size="icon" onClick={onClose} title="Close inspector">
            <XIcon className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {tab === "diff" ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {diffs.length > 0 && (
            <div className="flex items-center gap-1 overflow-x-auto border-b border-border bg-canvas/60 px-2 py-1.5">
              {diffs.map((d) => {
                const stats = countDiff(d.unifiedDiff);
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
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 px-6 text-center">
              <DiffIcon className="h-6 w-6 text-ink-dim" />
              <p className="text-xs font-medium text-ink-muted">No active diffs yet</p>
              <p className="max-w-xs text-xs text-ink-dim">
                When Code Mode proposes or applies file patches, live side-by-side diffs appear here in Monaco DiffEditor.
              </p>
            </div>
          )}
        </div>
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
