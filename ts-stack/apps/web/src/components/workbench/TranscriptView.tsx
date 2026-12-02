"use client";

import type { CodeDiffPayload, InteractionMode } from "@matrix-agent/shared-types";
import { Component, type ReactNode, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import type { WebToolCall, WebTranscriptEntry } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import { ChevronIcon, DiffIcon, SparkIcon, TerminalIcon } from "../icons.tsx";

class StreamdownErrorBoundary extends Component<
  { content: string; children: ReactNode },
  { hasError: boolean }
> {
  constructor(props: { content: string; children: ReactNode }) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: { content: string }) {
    if (this.state.hasError && prevProps.content !== this.props.content) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="whitespace-pre-wrap font-sans text-sm leading-relaxed text-ink">
          {this.props.content}
        </div>
      );
    }
    return this.props.children;
  }
}

function formatClock(iso?: string, ms?: number): string {
  const date = ms ? new Date(ms) : iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

function shortModel(modelId?: string): string {
  if (!modelId) return "";
  const parts = modelId.split("/");
  return parts[parts.length - 1] ?? modelId;
}

function ReasoningBlock({
  text,
  streaming,
  elapsedSec,
}: {
  text: string;
  streaming: boolean;
  elapsedSec: string;
}) {
  const [open, setOpen] = useState(false);
  const expanded = streaming || open;

  return (
    <div className="mb-3 rounded-lg border border-border/80 bg-sidebar/70">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left font-mono text-xs text-ink-dim transition-colors hover:text-ink-muted cursor-pointer"
      >
        <ChevronIcon
          className={cn("h-3 w-3 transition-transform", expanded && "rotate-90")}
        />
        <span className="italic">
          {streaming ? "Thinking..." : elapsedSec ? `Thought for ${elapsedSec}` : "Thought"}
        </span>
      </button>
      {expanded && (
        <div className="border-t border-border/60 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap text-ink-dim">
          {text.trim()}
        </div>
      )}
    </div>
  );
}

function ToolCallRow({ tool }: { tool: WebToolCall }) {
  const [expanded, setExpanded] = useState(false);
  const dot =
    tool.status === "running"
      ? "bg-amber animate-pulse"
      : tool.status === "error"
        ? "bg-crimson"
        : "bg-sage";

  const duration =
    tool.startedAtMs && tool.completedAtMs
      ? `${Math.max(1, tool.completedAtMs - tool.startedAtMs)}ms`
      : tool.status === "running"
        ? "running..."
        : "";

  return (
    <div className="mb-2 rounded-lg border border-border bg-sidebar/80 font-mono text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-surface-hover/50 cursor-pointer"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("h-2 w-2 shrink-0 rounded-full", dot)} />
          <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          <span className="truncate font-medium text-ink">{tool.toolName}</span>
        </span>
        <span className="shrink-0 text-[11px] text-ink-dim">{duration}</span>
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-border/70 px-3 py-2 text-[11px] text-ink-muted">
          <div>
            <span className="text-ink-dim">args: </span>
            <span className="break-all">{JSON.stringify(tool.args)}</span>
          </div>
          {tool.result !== undefined && (
            <pre className="max-h-48 overflow-auto rounded bg-canvas p-2 text-[11px] text-ink-muted">
              {typeof tool.result === "string"
                ? tool.result
                : JSON.stringify(tool.result, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export interface TranscriptViewProps {
  entries: WebTranscriptEntry[];
  mode: InteractionMode;
  onQuickPrompt: (prompt: string, targetMode?: InteractionMode) => void;
  onInspectDiff: (diff: CodeDiffPayload) => void;
}

const QUICK_STARTS: Array<{
  title: string;
  prompt: string;
  mode: InteractionMode;
}> = [
  {
    title: "今日日程与备忘",
    prompt: "帮我总结今天的日程安排，并整理需要优先处理的事项",
    mode: "chat",
  },
  {
    title: "架构分析与审查",
    prompt: "检查当前工作区的模块依赖关系，指出潜在的并发与边界问题",
    mode: "code",
  },
  {
    title: "本地模型快速问答",
    prompt: "用简明清晰的步骤说明 Apple Silicon MLX 推理优化的关键点",
    mode: "chat",
  },
  {
    title: "代码重构与 Diff",
    prompt: "帮我审阅最近修改的代码并给出最小化重构 Diff 建议",
    mode: "code",
  },
];

export function TranscriptView({
  entries,
  mode,
  onQuickPrompt,
  onInspectDiff,
}: TranscriptViewProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries]);

  if (entries.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-12">
        <div className="w-full max-w-2xl text-center">
          <div className="mx-auto mb-4 flex h-11 w-11 items-center justify-center rounded-2xl border border-terracotta/30 bg-terracotta/12 text-terracotta">
            <SparkIcon className="h-5 w-5" />
          </div>
          <h1 className="font-mono text-2xl font-semibold tracking-[0.22em] text-ink">
            MATRIX
          </h1>
          <p className="mt-2 text-sm text-ink-muted">
            {mode === "code"
              ? "Code Mode — 工作区检索、LSP 诊断、Monaco Diff 与高危审批"
              : "Chat Mode — 本地 MLX 推理、长期记忆与 Apple 生态工具"}
          </p>

          <div className="mt-8 grid grid-cols-1 gap-2.5 text-left sm:grid-cols-2">
            {QUICK_STARTS.map((item) => (
              <button
                key={item.title}
                type="button"
                onClick={() => onQuickPrompt(item.prompt, item.mode)}
                className="group rounded-xl border border-border bg-surface/70 p-3.5 transition-all hover:border-border-strong hover:bg-surface cursor-pointer"
              >
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-ink group-hover:text-terracotta">
                    {item.title}
                  </span>
                  <span
                    className={cn(
                      "font-mono text-[10px] uppercase",
                      item.mode === "code" ? "text-amber" : "text-terracotta",
                    )}
                  >
                    {item.mode}
                  </span>
                </div>
                <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-ink-dim">
                  {item.prompt}
                </p>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-5">
        {entries.map((entry) => {
          if (entry.role === "system") {
            return (
              <div
                key={entry.id}
                className="flex items-center justify-center gap-3 py-1 font-mono text-[11px] text-ink-dim"
              >
                <span className="h-px flex-1 bg-border/70" />
                <span>{entry.content}</span>
                <span className="h-px flex-1 bg-border/70" />
              </div>
            );
          }

          if (entry.role === "user") {
            return (
              <div
                key={entry.id}
                className={cn(
                  "rounded-xl border border-border border-l-[3px] bg-surface px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap text-ink",
                  entry.mode === "code" ? "border-l-amber" : "border-l-terracotta",
                )}
              >
                {entry.content}
              </div>
            );
          }

          const elapsedSec =
            entry.startedAtMs && entry.completedAtMs
              ? `${Math.max(0.1, (entry.completedAtMs - entry.startedAtMs) / 1000).toFixed(1)}s`
              : "";

          return (
            <div key={entry.id} className="flex flex-col px-1">
              {entry.reasoning && entry.reasoning.trim().length > 0 && (
                <ReasoningBlock
                  text={entry.reasoning}
                  streaming={entry.streaming}
                  elapsedSec={elapsedSec}
                />
              )}

              {entry.tools.map((tool) => (
                <ToolCallRow key={tool.callId} tool={tool} />
              ))}

              {entry.diffs.length > 0 && (
                <div className="mb-3 flex flex-wrap gap-2">
                  {entry.diffs.map((diff) => (
                    <button
                      key={`${entry.id}-${diff.filePath}`}
                      type="button"
                      onClick={() => onInspectDiff(diff)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber/35 bg-amber/10 px-2.5 py-1 font-mono text-xs text-amber transition-colors hover:bg-amber/20 cursor-pointer"
                    >
                      <DiffIcon className="h-3.5 w-3.5" />
                      <span>{diff.filePath}</span>
                    </button>
                  ))}
                </div>
              )}

              {entry.content.length > 0 && (
                <div className="claude-streamdown">
                  <StreamdownErrorBoundary content={entry.content}>
                    <Streamdown
                      mode="streaming"
                      isAnimating={entry.streaming}
                      caret="block"
                    >
                      {entry.content}
                    </Streamdown>
                  </StreamdownErrorBoundary>
                </div>
              )}

              {entry.error && (
                <div className="mt-2 rounded-lg border border-crimson/40 border-l-[3px] border-l-crimson bg-crimson/10 px-3.5 py-2 font-mono text-xs text-crimson">
                  ✗ {entry.error}
                </div>
              )}

              {!entry.streaming && (
                <div className="mt-2.5 flex items-center gap-1.5 font-mono text-[11px] text-ink-dim">
                  <span
                    className={entry.mode === "code" ? "text-amber" : "text-terracotta"}
                  >
                    ▣
                  </span>
                  <span className="text-ink-muted">
                    {entry.mode === "code" ? "Code" : "Chat"}
                  </span>
                  {entry.modelId && <span>· {shortModel(entry.modelId)}</span>}
                  {elapsedSec && <span>· {elapsedSec}</span>}
                  {entry.usage &&
                    entry.usage.promptTokens + entry.usage.completionTokens > 0 && (
                      <span>
                        · {entry.usage.promptTokens + entry.usage.completionTokens} tok
                      </span>
                    )}
                  <span>· {formatClock(entry.createdAt, entry.completedAtMs)}</span>
                </div>
              )}
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
