"use client";

import type { CodeDiffPayload } from "@matrix-agent/shared-types";
import dynamic from "next/dynamic";
import { useEffect, useMemo, useState } from "react";
import { cn } from "../../lib/cn.ts";
import { DiffIcon, XIcon } from "../icons.tsx";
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

export interface DiffInspectorProps {
  diffs: CodeDiffPayload[];
  selectedPath: string | null;
  themeMode: "light" | "dark";
  onSelectPath: (path: string) => void;
  onClose: () => void;
}

export function DiffInspector({
  diffs,
  selectedPath,
  themeMode,
  onSelectPath,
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

  return (
    <section className="fixed inset-0 z-50 flex h-full w-full min-w-0 shrink-0 flex-col border-l border-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:static md:z-auto md:h-full md:w-[44%] md:min-w-[400px] md:max-w-[760px]">
      {/* Inspector Header */}
      <div className="flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-border px-3 pt-[env(safe-area-inset-top)]">
        <div className="flex min-w-0 items-center gap-1.5 rounded-lg border border-border bg-canvas px-2 py-1">
          <DiffIcon className="h-3 w-3" />
          <span className="text-xs font-medium text-ink">Diff ({diffs.length})</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {activeDiff && hasSideContent && (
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
            /* Empty state aligned with the macOS CodeInspectorPanel UI
               (icon + zh title + zh subtitle, 10px rhythm, centered). */
            <div className="flex flex-1 flex-col items-center justify-center gap-2.5 px-6 text-center">
              <DiffIcon className="h-6.5 w-6.5 text-ink-dim" />
              <p className="text-[13px] font-medium text-ink-muted">
                当前会话暂无代码变更
              </p>
              <p className="max-w-xs text-[11.5px] leading-relaxed text-ink-dim">
                OpenCode 修改工作区文件后，diff
                会实时出现在这里。
              </p>
            </div>
          )}
      </div>
    </section>
  );
}
