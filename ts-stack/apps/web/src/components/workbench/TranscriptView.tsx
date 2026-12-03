"use client";

import type { CodeDiffPayload, InteractionMode } from "@matrix-agent/shared-types";
import { Component, type ReactNode, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import type { WebToolCall, WebTranscriptEntry } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import {
  CheckIcon,
  ChevronIcon,
  CopyIcon,
  DiffIcon,
  MatrixLogoIcon,
  TerminalIcon,
} from "../icons.tsx";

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
    <div className="mb-3 overflow-hidden rounded-xl border border-border/75 bg-sidebar/60">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left font-mono text-xs text-ink-dim transition-colors hover:text-ink-muted cursor-pointer"
      >
        <ChevronIcon
          className={cn("h-3 w-3 transition-transform duration-150", expanded && "rotate-90")}
        />
        <span>
          {streaming ? "正在思考..." : elapsedSec ? `已思考 ${elapsedSec}` : "思考过程"}
        </span>
      </button>
      {expanded && (
        <div className="border-t border-border/50 px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-ink-dim">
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
        ? "执行中..."
        : "";

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-border/80 bg-sidebar/75 font-mono text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-surface-hover/50 cursor-pointer"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
          <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          <span className="truncate font-medium text-ink">{tool.toolName}</span>
        </span>
        <span className="shrink-0 text-[11px] text-ink-dim">{duration}</span>
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-border/60 px-3 py-2 text-[11px] text-ink-muted">
          <div>
            <span className="text-ink-dim">args: </span>
            <span className="break-all">{JSON.stringify(tool.args)}</span>
          </div>
          {tool.result !== undefined && (
            <pre className="max-h-48 overflow-auto rounded-lg bg-canvas p-2 text-[11px] text-ink-muted">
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

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {}
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-dim transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
      title="复制回复"
    >
      {copied ? (
        <>
          <CheckIcon className="h-3 w-3 text-sage" />
          <span className="text-sage">已复制</span>
        </>
      ) : (
        <>
          <CopyIcon className="h-3 w-3" />
          <span>复制</span>
        </>
      )}
    </button>
  );
}

export interface TranscriptViewProps {
  entries: WebTranscriptEntry[];
  mode: InteractionMode;
  heroComposer?: ReactNode;
  onQuickPrompt: (prompt: string, targetMode?: InteractionMode) => void;
  onInspectDiff: (diff: CodeDiffPayload) => void;
}

const QUICK_STARTS: Array<{
  label: string;
  prompt: string;
  mode: InteractionMode;
}> = [
  {
    label: "今日日程与备忘",
    prompt: "帮我查看今天的日历日程，并整理需要优先处理的事项",
    mode: "chat",
  },
  {
    label: "打开 Chrome 搜索",
    prompt: "打开 Chrome 搜索 OpenCode 2.0 最新特性",
    mode: "chat",
  },
  {
    label: "审阅工作区状态",
    prompt: "检查当前 Git 工作区变更状态并总结模块结构",
    mode: "code",
  },
  {
    label: "代码重构与 Diff",
    prompt: "审阅最近修改的代码并给出最小化重构 Diff 建议",
    mode: "code",
  },
];

export function TranscriptView({
  entries,
  mode,
  heroComposer,
  onQuickPrompt,
  onInspectDiff,
}: TranscriptViewProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [entries]);

  // Claude / Claude Code Centered Welcome Hero + Centered Floating Input
  if (entries.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-12 pt-6">
        <div className="w-full max-w-2xl">
          {/* Editorial Greeting */}
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="mb-3.5 flex h-12 w-12 items-center justify-center rounded-2xl border border-border bg-surface text-ink shadow-2xs">
              <MatrixLogoIcon className="h-7 w-7" />
            </div>
            <h1 className="text-2xl font-semibold tracking-tight text-ink sm:text-[28px]">
              {mode === "code" ? "准备好开始编码了吗？" : "今天想聊点什么？"}
            </h1>
            <p className="mt-1.5 text-sm text-ink-dim">
              {mode === "code"
                ? "Code 模式 · 连接工作区检索、OpenCode 工具链与 Monaco Diff 审查"
                : "Chat 模式 · 本地 Apple Silicon MLX 与云端网关统一路由"}
            </p>
          </div>

          {/* Centered Floating Composer */}
          {heroComposer}

          {/* Curated Claude-Style Quick Pills */}
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {QUICK_STARTS.map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => onQuickPrompt(item.prompt, item.mode)}
                className="inline-flex items-center gap-1.5 rounded-full border border-border bg-surface/75 px-3.5 py-1.5 text-xs text-ink-muted transition-all hover:border-border-strong hover:bg-surface hover:text-ink cursor-pointer"
              >
                <span
                  className={cn(
                    "h-1.5 w-1.5 rounded-full",
                    item.mode === "code" ? "bg-amber" : "bg-terracotta",
                  )}
                />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        {entries.map((entry) => {
          if (entry.role === "system") {
            return (
              <div
                key={entry.id}
                className="flex items-center justify-center gap-3 py-1 font-mono text-[11px] text-ink-dim"
              >
                <span className="h-px flex-1 bg-border/60" />
                <span>{entry.content}</span>
                <span className="h-px flex-1 bg-border/60" />
              </div>
            );
          }

          // Claude-Style Soft Warm Rounded User Message Card
          if (entry.role === "user") {
            return (
              <div key={entry.id} className="flex justify-end">
                <div className="max-w-[85%] rounded-2xl border border-border/80 bg-surface-hover/85 px-4 py-3 text-[15px] leading-relaxed whitespace-pre-wrap text-ink shadow-2xs">
                  {entry.content}
                </div>
              </div>
            );
          }

          const elapsedSec =
            entry.startedAtMs && entry.completedAtMs
              ? `${Math.max(0.1, (entry.completedAtMs - entry.startedAtMs) / 1000).toFixed(1)}s`
              : "";

          // Claude-Style Editorial Assistant Turn
          return (
            <div key={entry.id} className="group flex gap-3.5">
              <div
                className={cn(
                  "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border bg-surface text-ink",
                  entry.mode === "code"
                    ? "border-amber/35"
                    : "border-border",
                )}
              >
                <MatrixLogoIcon className="h-4 w-4" />
              </div>

              <div className="min-w-0 flex-1">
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
                  <div className="mt-2 rounded-xl border border-crimson/40 bg-crimson/10 px-3.5 py-2.5 font-mono text-xs text-crimson">
                    ✗ {entry.error}
                  </div>
                )}

                {!entry.streaming && (
                  <div className="mt-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] text-ink-dim">
                    <div className="flex items-center gap-1.5">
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

                    {entry.content.length > 0 && (
                      <div className="opacity-0 transition-opacity group-hover:opacity-100">
                        <CopyButton text={entry.content} />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
