"use client";

import { createCodePlugin } from "@streamdown/code";
import type {
  CodeDiffPayload,
  FormRequest,
  InteractionMode,
  TranscriptPart,
} from "@matrix-agent/shared-types";
import {
  groupTranscriptForRender,
  summarizeActivity,
  type ActivityPart,
} from "@matrix-agent/shared-types";
import { Component, type ComponentProps, type ReactNode, useEffect, useRef, useState } from "react";
import { Streamdown } from "streamdown";
import type { WebToolCall, WebTranscriptEntry } from "../../hooks/use-omni-workbench.ts";
import { cn } from "../../lib/cn.ts";
import {
  CheckIcon,
  ChatIcon,
  ChevronDownIcon,
  ChevronIcon,
  CopyIcon,
  DiffIcon,
  MatrixLogoIcon,
  PencilIcon,
  RefreshIcon,
  SparkIcon,
  TerminalIcon,
  UndoIcon,
} from "../icons.tsx";
import { FormBanner } from "./FormBanner.tsx";
import {
  friendlyToolLabel,
  isQuestionTool,
  isTodoTool,
  QuestionCard,
  TodoCard,
} from "./StructuredParts.tsx";

/** Compact, non-animated markdown renderer for reasoning text. */
function ReasoningMarkdown({ text }: { text: string }) {
  return (
    <div className="claude-streamdown reasoning-md">
      <StreamdownErrorBoundary content={text}>
        <Streamdown
          mode="static"
          plugins={STREAMDOWN_PLUGINS}
          shikiTheme={STREAMDOWN_SHIKI_THEME}
          controls={STREAMDOWN_CONTROLS}
          components={STREAMDOWN_COMPONENTS}
          mermaid={STREAMDOWN_MERMAID}
        >
          {text}
        </Streamdown>
      </StreamdownErrorBoundary>
    </div>
  );
}

/** Last non-empty line of streaming reasoning, used as a live one-line preview. */
function reasoningTail(text: string): string {
  const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "").replace(/^[#>*\-\s]+/, "").slice(0, 160);
}

const STREAMDOWN_SHIKI_THEME: ["github-light", "github-dark"] = [
  "github-light",
  "github-dark",
];

const STREAMDOWN_PLUGINS: NonNullable<ComponentProps<typeof Streamdown>["plugins"]> = {
  code: createCodePlugin({
    themes: STREAMDOWN_SHIKI_THEME,
  }),
};

const STREAMDOWN_CONTROLS: NonNullable<ComponentProps<typeof Streamdown>["controls"]> = {
  mermaid: false,
};

const STREAMDOWN_COMPONENTS: NonNullable<ComponentProps<typeof Streamdown>["components"]> = {
  // Override default Streamdown image wrapper (which puts <div> inside <p> and triggers React 19 DOM nesting errors)
  img: ({ src, alt }) => {
    if (!src || typeof src !== "string") return null;
    return (
      <img
        src={src}
        alt={typeof alt === "string" ? alt : ""}
        loading="lazy"
        className="my-2 inline-block max-h-96 max-w-full rounded-xl border border-border object-contain"
      />
    );
  },
};

const STREAMDOWN_MERMAID: NonNullable<ComponentProps<typeof Streamdown>["mermaid"]> = {
  errorComponent: ({ chart }) => (
    <pre className="my-3 overflow-x-auto rounded-xl border border-border bg-pre-bg p-3 font-mono text-xs text-ink">
      <code>{chart}</code>
    </pre>
  ),
};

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

  componentDidCatch(error: Error) {
    console.warn("[StreamdownErrorBoundary]", error);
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

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

/** One-line, human-readable preview of the most meaningful tool argument. */
function toolArgPreview(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  for (const key of ["command", "path", "filePath", "pattern", "query", "url", "description"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) return value.trim().replace(/\s+/g, " ");
  }
  return "";
}

function ThinkingDots({ label }: { label: string }) {
  return (
    <div className="mb-2 flex items-center gap-2 text-xs text-ink-dim">
      <span className="flex items-center gap-1" aria-hidden>
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            style={{ animationDelay: `${i * 160}ms` }}
            className="claude-dot inline-block h-1.5 w-1.5 rounded-full bg-terracotta"
          />
        ))}
      </span>
      <span className="shimmer-text">{label}</span>
    </div>
  );
}

function CollapsibleUserText({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > 800 || text.split("\n").length > 12;
  return (
    <>
      <div className={cn("relative", long && !expanded && "max-h-64 overflow-hidden")}>
        {text}
        {long && !expanded && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-surface-hover to-transparent" />
        )}
      </div>
      {long && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 text-xs font-medium text-ink-dim hover:text-ink cursor-pointer"
        >
          {expanded ? "收起" : "展开全部"}
        </button>
      )}
    </>
  );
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
  // Reasoning stays collapsed by default (a quiet inline capsule); the user
  // opts in to the full chain of thought. While streaming, the capsule shows
  // a live timer plus a one-line preview of the latest thought.
  const expanded = open;
  const tail = streaming && !expanded ? reasoningTail(text) : "";
  const charCount = text.trim().replace(/\s+/g, "").length;
  const trimmed = text.trim();

  return (
    <div className="mb-3.5">
      {/* Inline capsule trigger — lighter than a full-width card so long
          reasoning chains never visually compete with the answer itself. */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={expanded}
          title={expanded ? "收起思考过程" : "展开思考过程"}
          className={cn(
            "inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs transition-colors cursor-pointer",
            streaming
              ? "border-terracotta/40 bg-terracotta/[0.06]"
              : "border-border/80 bg-surface/60 hover:border-border-strong hover:bg-surface-hover/80",
          )}
        >
          {streaming ? (
            <span className="flex items-center gap-1" aria-hidden>
              {[0, 1, 2].map((i) => (
                <span
                  key={i}
                  style={{ animationDelay: `${i * 160}ms` }}
                  className="claude-dot inline-block h-1 w-1 rounded-full bg-terracotta"
                />
              ))}
            </span>
          ) : (
            <SparkIcon className="h-3.5 w-3.5 shrink-0 text-terracotta/70" />
          )}
          <span
            className={cn(
              "font-medium",
              streaming ? "shimmer-text text-ink-muted" : "text-ink-dim",
            )}
          >
            {streaming ? "正在思考" : elapsedSec ? `已思考 ${elapsedSec}` : "思考过程"}
          </span>
          {streaming && elapsedSec && (
            <span className="font-mono text-[10px] tabular-nums text-ink-dim/80">{elapsedSec}</span>
          )}
          <ChevronIcon
            className={cn(
              "h-3 w-3 shrink-0 text-ink-dim/70 transition-transform duration-200",
              expanded && "rotate-180",
            )}
          />
        </button>
        {!expanded && !streaming && charCount > 0 && (
          <span className="font-mono text-[10.5px] text-ink-dim/60">
            {charCount.toLocaleString()} 字
          </span>
        )}
      </div>

      {/* Live preview of the latest thought while streaming (collapsed). */}
      {tail && (
        <p className="mt-1.5 line-clamp-2 pl-1 text-xs italic leading-5 text-ink-dim/85">{tail}</p>
      )}

      {/* Expanded body: a quiet, quoted margin note. */}
      {expanded && trimmed.length > 0 && (
        <div className="reasoning-reveal mt-2.5 pl-1">
          <div className="max-h-72 overflow-y-auto overscroll-contain rounded-xl border-l-2 border-terracotta/25 bg-sidebar/35 py-2.5 pl-3.5 pr-3">
            <ReasoningMarkdown text={trimmed} />
          </div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <span className="font-mono text-[10.5px] text-ink-dim/70">
              {charCount.toLocaleString()} 字{elapsedSec ? ` · ${elapsedSec}` : ""}
            </span>
            <CopyButton text={trimmed} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * OpenCode 2.4.x only reports the tool id in `session.tool.*` events, so older
 * persisted messages (and any client that missed `session.tool.input.started`)
 * may still carry the generic name "tool". Infer a readable label from args.
 */
function displayToolName(tool: WebToolCall): string {
  if (tool.toolName && tool.toolName !== "tool") return tool.toolName;
  const args = tool.args ?? {};
  if (typeof args.command === "string") return "shell";
  if (typeof args.pattern === "string") return "grep";
  if (typeof args.path === "string") {
    if ("content" in args || "oldString" in args || "newString" in args) return "edit";
    return "read";
  }
  if (typeof args.query === "string") return "search";
  return tool.toolName || "tool";
}

function formatToolResult(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (Array.isArray(result)) {
    const text = result
      .map((part) =>
        part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .filter(Boolean)
      .join("\n");
    if (text) return text;
  }
  try {
    return JSON.stringify(result, null, 2) ?? "";
  } catch {
    return String(result);
  }
}

function ToolCallRow({ tool }: { tool: WebToolCall }) {
  const [expanded, setExpanded] = useState(false);
  const dot =
    tool.status === "running"
      ? "bg-amber animate-pulse"
      : tool.status === "error"
        ? "bg-crimson"
        : "bg-sage";
  const toolLabel = friendlyToolLabel(displayToolName(tool));

  const duration =
    tool.startedAtMs && tool.completedAtMs
      ? formatDuration(tool.completedAtMs - tool.startedAtMs)
      : tool.status === "running"
        ? "执行中..."
        : "";
  const preview = toolArgPreview(tool.args);

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-border/70 bg-sidebar/50 font-mono text-xs">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-surface-hover/50 cursor-pointer"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
          <TerminalIcon className="h-3.5 w-3.5 shrink-0 text-ink-dim" />
          <span className="shrink-0 font-medium text-ink">{toolLabel}</span>
          {preview && <span className="truncate text-ink-dim">{preview}</span>}
        </span>
        <span className="shrink-0 text-[11px] text-ink-dim">{duration}</span>
      </button>
      {expanded && (
        <div className="space-y-1.5 border-t border-border/60 px-3 py-2 text-[11px] text-ink-muted">
          <div className="text-[10px] uppercase tracking-wide text-ink-dim">参数</div>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas p-2 text-[11px] text-ink-muted">
            {JSON.stringify(tool.args ?? {}, null, 2)}
          </pre>
          {tool.result !== undefined && (
            <>
              <div className="text-[10px] uppercase tracking-wide text-ink-dim">结果</div>
              <pre
                className={cn(
                  "max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas p-2 text-[11px]",
                  tool.status === "error" ? "text-crimson" : "text-ink-muted",
                )}
              >
                {formatToolResult(tool.result)}
              </pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function IconActionButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
      className={cn(
        "group/btn relative inline-flex h-6 w-6 items-center justify-center rounded-md text-ink-dim transition-colors",
        disabled
          ? "cursor-not-allowed opacity-40"
          : "cursor-pointer hover:bg-surface-hover hover:text-ink",
      )}
    >
      {children}
      <span className="pointer-events-none absolute -top-7 left-1/2 z-20 -translate-x-1/2 whitespace-nowrap rounded-md border border-border bg-surface px-1.5 py-0.5 font-sans text-[11px] text-ink shadow-md opacity-0 transition-opacity group-hover/btn:opacity-100">
        {label}
      </span>
    </button>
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
    <IconActionButton label={copied ? "已复制" : "复制"} onClick={() => void handleCopy()}>
      {copied ? (
        <CheckIcon className="h-3.5 w-3.5 text-sage" />
      ) : (
        <CopyIcon className="h-3.5 w-3.5" />
      )}
    </IconActionButton>
  );
}

function toWebToolCall(part: Extract<TranscriptPart, { kind: "tool" }>): WebToolCall {
  return {
    callId: part.callId,
    engine: "opencode",
    toolName: part.toolName,
    args: part.args,
    status: part.status,
    ...(part.result !== undefined ? { result: part.result } : {}),
    startedAtMs: Date.parse(part.startedAt) || undefined,
    completedAtMs: part.completedAt ? Date.parse(part.completedAt) || undefined : undefined,
  };
}

/**
 * Antigravity-style "Worked for …" fold: groups adjacent reasoning/tool steps
 * into one collapsible activity block while keeping text answers visible.
 */
function ActivityGroup({
  parts,
  active,
  elapsedSec,
}: {
  parts: ActivityPart[];
  active: boolean;
  elapsedSec: string;
}) {
  const [open, setOpen] = useState(false);
  // Default collapsed: only the summary header is shown. `active` still drives
  // the "正在执行…" label and pulsing dot, but never force-expands the fold.
  const expanded = open;
  const summary = summarizeActivity(parts);
  const duration =
    summary.startedAtMs !== undefined && summary.completedAtMs !== undefined
      ? `${Math.max(0.1, (summary.completedAtMs - summary.startedAtMs) / 1000).toFixed(1)}s`
      : elapsedSec;
  const label = active ? "正在执行" : duration ? `已工作 ${duration}` : "执行过程";
  // Live "current step" shown in the collapsed header while the turn runs.
  const lastPart = parts[parts.length - 1];
  const currentStep =
    active && !expanded && lastPart
      ? lastPart.kind === "reasoning"
        ? `思考：${reasoningTail(lastPart.text)}`
        : `${friendlyToolLabel(displayToolName(toWebToolCall(lastPart)))} ${toolArgPreview(lastPart.args)}`.trim()
      : "";
  const meta = [
    summary.toolCount > 0 ? `${summary.toolCount} 次工具调用` : "",
    summary.reasoningCount > 0 ? `${summary.reasoningCount} 段思考` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const dot = summary.hasError
    ? "bg-crimson"
    : summary.running || active
      ? "bg-amber animate-pulse"
      : "bg-sage";

  return (
    <div
      className={cn(
        "mb-3 overflow-hidden rounded-2xl border bg-sidebar/45",
        summary.hasError ? "border-crimson/40" : active ? "border-amber/35" : "border-border/70",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3.5 py-2 text-left text-xs text-ink-dim transition-colors hover:text-ink-muted cursor-pointer"
      >
        <ChevronIcon
          className={cn("h-3 w-3 shrink-0 transition-transform duration-150", expanded && "rotate-90")}
        />
        <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
        <span className={cn("shrink-0 font-medium text-ink-muted", active && "shimmer-text")}>
          {label}
        </span>
        {meta && (
          <span className="ml-auto shrink-0 font-mono text-[10.5px] text-ink-dim">{meta}</span>
        )}
      </button>
      {currentStep && (
        <div className="px-3.5 pb-2 pl-9 font-mono text-[11px] leading-5 text-ink-dim">
          <span className="line-clamp-2">{currentStep}</span>
        </div>
      )}
      {expanded && (
        <div className="border-t border-border/50 px-3.5 py-3 pl-9">
          <div className="space-y-2 border-l-2 border-border/70 pl-3">
            {parts.map((part) =>
              part.kind === "reasoning" ? (
                <div
                  key={part.partId}
                  className="max-h-72 overflow-y-auto overscroll-contain rounded-xl border-l-2 border-terracotta/25 bg-sidebar/35 px-3.5 py-2.5"
                >
                  <ReasoningMarkdown text={part.text.trim()} />
                </div>
              ) : (
                <ToolCallRow key={part.callId} tool={toWebToolCall(part)} />
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function PartsTimeline({
  parts,
  elapsedSec,
  streaming,
  hideRunningQuestion = false,
}: {
  parts: TranscriptPart[];
  elapsedSec: string;
  streaming: boolean;
  /**
   * While the answerable card is live at the end of the transcript, the
   * read-only "waiting for your answer" card would be a redundant duplicate.
   */
  hideRunningQuestion?: boolean;
}) {
  // Only the latest todo snapshot is lifted out (earlier ones stay in the fold);
  // every question is shown so the user sees what was asked and answered.
  let lastTodoCallId: string | undefined;
  for (const part of parts) {
    if (part.kind === "tool" && isTodoTool(part.toolName)) lastTodoCallId = part.callId;
  }
  const groups = groupTranscriptForRender(parts, {
    isStandalone: (part) => part.callId === lastTodoCallId || isQuestionTool(part.toolName),
  });
  return (
    <>
      {groups.map((group, index) => {
        const isLast = index === groups.length - 1;
        if (group.kind === "standalone") {
          if (isTodoTool(group.part.toolName)) {
            return <TodoCard key={group.id} part={group.part} />;
          }
          if (hideRunningQuestion && group.part.status === "running") return null;
          return <QuestionCard key={group.id} part={group.part} />;
        }
        if (group.kind === "activity") {
          return (
            <ActivityGroup
              key={group.id}
              parts={group.parts}
              active={streaming && isLast}
              elapsedSec={elapsedSec}
            />
          );
        }
        return (
          <div key={group.id} className="claude-streamdown mb-3">
            <StreamdownErrorBoundary content={group.part.text}>
              <Streamdown
                mode={streaming && isLast ? "streaming" : "static"}
                isAnimating={streaming && isLast}
                caret="block"
                plugins={STREAMDOWN_PLUGINS}
                shikiTheme={STREAMDOWN_SHIKI_THEME}
                controls={STREAMDOWN_CONTROLS}
                components={STREAMDOWN_COMPONENTS}
                mermaid={STREAMDOWN_MERMAID}
              >
                {group.part.text}
              </Streamdown>
            </StreamdownErrorBoundary>
          </div>
        );
      })}
    </>
  );
}

function DiffChips({
  diffs,
  entryId,
  onInspectDiff,
}: {
  diffs: CodeDiffPayload[];
  entryId: string;
  onInspectDiff: (diff: CodeDiffPayload) => void;
}) {
  if (diffs.length === 0) return null;
  return (
    <div className="mb-3 flex flex-wrap gap-2">
      {diffs.map((diff, diffIndex) => (
        <button
          key={`${entryId}-${diff.filePath}-${diffIndex}`}
          type="button"
          onClick={() => onInspectDiff(diff)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-amber/35 bg-amber/10 px-2.5 py-1 font-mono text-xs text-amber transition-colors hover:bg-amber/20 cursor-pointer"
        >
          <DiffIcon className="h-3.5 w-3.5" />
          <span>{diff.filePath}</span>
        </button>
      ))}
    </div>
  );
}

export interface TranscriptViewProps {
  entries: WebTranscriptEntry[];
  mode: InteractionMode;
  isRunning?: boolean;
  heroComposer?: ReactNode;
  /** Pending OpenCode question, rendered inline as the latest transcript card. */
  pendingForm?: FormRequest | null;
  onReplyForm?: (
    formId: string,
    answer: Record<string, string | number | boolean | string[]>,
  ) => void;
  onCancelForm?: (formId: string) => void;
  onQuickPrompt: (prompt: string, targetMode?: InteractionMode) => void;
  onInspectDiff: (diff: CodeDiffPayload) => void;
  onRecallMessage: (index: number) => void;
  onRegenerateMessage: (index: number) => void;
  onEditAndResend: (index: number, content: string) => void;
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
  isRunning = false,
  heroComposer,
  pendingForm,
  onReplyForm,
  onCancelForm,
  onQuickPrompt,
  onInspectDiff,
  onRecallMessage,
  onRegenerateMessage,
  onEditAndResend,
}: TranscriptViewProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  const lastUserIdRef = useRef<string | undefined>(undefined);
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const editTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const startEdit = (idx: number, content: string) => {
    setEditingIndex(idx);
    setEditingText(content);
    requestAnimationFrame(() => {
      const el = editTextareaRef.current;
      if (!el) return;
      el.focus();
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 260)}px`;
      el.setSelectionRange(content.length, content.length);
    });
  };

  const commitEdit = (idx: number) => {
    const trimmed = editingText.trim();
    if (!trimmed) return;
    setEditingIndex(null);
    setEditingText("");
    onEditAndResend(idx, trimmed);
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Always jump to the bottom when the user sends a new message.
    const lastUser = [...entries].reverse().find((e) => e.role === "user");
    const userJustSent = lastUser && lastUser.id !== lastUserIdRef.current;
    lastUserIdRef.current = lastUser?.id;
    // Otherwise only follow the stream when the user is already near the bottom,
    // and use instant scrolling while tokens arrive (smooth per token is jank).
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 180;
    if (!nearBottom && !userJustSent) return;
    const streaming = entries[entries.length - 1]?.streaming ?? false;
    el.scrollTo({ top: el.scrollHeight, behavior: streaming ? "auto" : "smooth" });
  }, [entries, pendingForm?.id]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 320);
  };

  const jumpToBottom = () => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  };

  // Claude / Claude Code Centered Welcome Hero + Centered Floating Input
  if (entries.length === 0 && !pendingForm) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 pb-12 pt-6">
        <div className="w-full max-w-2xl">
          {/* Editorial Greeting */}
          <div className="mb-6 flex flex-col items-center text-center">
            <div className="flex items-center justify-center gap-3">
              <MatrixLogoIcon className="h-8 w-8 shrink-0 text-ink sm:h-9 sm:w-9" />
              <h1 className="font-serif text-[28px] font-normal tracking-[-0.02em] text-ink sm:text-[34px]">
                {mode === "code" ? "准备好开始编码了吗？" : "今天想聊点什么？"}
              </h1>
            </div>
            <p className="mt-2 text-sm text-ink-dim">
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
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div ref={scrollRef} onScroll={handleScroll} className="flex-1 overflow-y-auto px-4 py-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-7">
        {entries.map((entry, idx) => {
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

          // Claude-Style Soft Warm Rounded User Message Card with Edit, Copy & Recall
          if (entry.role === "user") {
            const isEditing = editingIndex === idx;
            if (isEditing) {
              return (
                <div key={entry.id} className="flex justify-end">
                  <div className="w-full max-w-[85%] rounded-2xl border border-terracotta/50 bg-surface p-3 shadow-sm ring-2 ring-terracotta/15">
                    <textarea
                      ref={editTextareaRef}
                      rows={2}
                      value={editingText}
                      onChange={(e) => {
                        setEditingText(e.target.value);
                        e.target.style.height = "auto";
                        e.target.style.height = `${Math.min(e.target.scrollHeight, 260)}px`;
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          e.preventDefault();
                          setEditingIndex(null);
                          return;
                        }
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          commitEdit(idx);
                        }
                      }}
                      className="max-h-64 w-full resize-none bg-transparent text-[15px] leading-relaxed text-ink focus:outline-none"
                    />
                    <div className="mt-2 flex items-center justify-between gap-2 pt-1.5 border-t border-border/60">
                      <span className="text-[11px] text-ink-dim">
                        修改后将重新生成此条及之后的回复
                      </span>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingIndex(null)}
                          className="rounded-lg border border-border px-2.5 py-1 text-xs text-ink-muted transition-colors hover:bg-surface-hover hover:text-ink cursor-pointer"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={!editingText.trim()}
                          onClick={() => commitEdit(idx)}
                          className={cn(
                            "rounded-lg px-3 py-1 text-xs font-medium transition-colors",
                            editingText.trim()
                              ? "bg-terracotta text-terracotta-fg hover:bg-terracotta-hover cursor-pointer"
                              : "bg-surface-hover text-ink-dim opacity-50 cursor-not-allowed",
                          )}
                        >
                          保存并发送
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            }

            return (
              <div key={entry.id} className="group flex flex-col items-end gap-1">
                <div className="max-w-[85%] rounded-2xl rounded-br-md bg-surface-hover px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap break-words text-ink">
                  <CollapsibleUserText text={entry.content} />
                </div>
                <div className="flex items-center gap-0.5 pr-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <IconActionButton
                    label="编辑"
                    disabled={isRunning}
                    onClick={() => startEdit(idx, entry.content)}
                  >
                    <PencilIcon className="h-3.5 w-3.5" />
                  </IconActionButton>
                  <CopyButton text={entry.content} />
                  <IconActionButton label="撤回" onClick={() => onRecallMessage(idx)}>
                    <UndoIcon className="h-3.5 w-3.5" />
                  </IconActionButton>
                </div>
              </div>
            );
          }

          const elapsedSec =
            entry.startedAtMs && entry.completedAtMs
              ? `${Math.max(0.1, (entry.completedAtMs - entry.startedAtMs) / 1000).toFixed(1)}s`
              : "";
          const hasAuthoritativeParts = entry.parts.length > 0;
          const hasTextPart = entry.parts.some(
            (part) => part.kind === "text" && part.text.trim().length > 0,
          );
          const showNoTextNote =
            hasAuthoritativeParts && !hasTextPart && !entry.error && !entry.streaming;
          const copyText =
            entry.content ||
            entry.parts
              .filter((part) => part.kind === "text")
              .map((part) => (part as { text: string }).text)
              .join("\n\n");

          // Claude-Style Editorial Assistant Turn
          return (
            <div key={entry.id} className="group flex gap-3.5">
              <div className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center text-ink">
                <MatrixLogoIcon className="h-5 w-5" />
              </div>

              <div className="min-w-0 flex-1">
                {hasAuthoritativeParts ? (
                  <>
                    <PartsTimeline
                      parts={entry.parts}
                      elapsedSec={elapsedSec}
                      streaming={entry.streaming}
                      hideRunningQuestion={Boolean(pendingForm)}
                    />
                    {entry.streaming &&
                      !entry.parts.some(
                        (part) =>
                          (part.kind === "text" || part.kind === "reasoning") &&
                          part.text.trim().length > 0,
                      ) &&
                      !entry.parts.some((part) => part.kind === "tool") && (
                        <ThinkingDots label="正在思考…" />
                      )}
                    <DiffChips
                      diffs={entry.diffs}
                      entryId={entry.id}
                      onInspectDiff={onInspectDiff}
                    />
                    {showNoTextNote && (
                      <div className="mb-3 rounded-xl border border-border/70 bg-sidebar/60 px-3.5 py-2.5 font-mono text-xs leading-relaxed text-ink-dim">
                        {entry.interrupted
                          ? "本轮已中断，未生成文字回答。上方保留了思考过程与工具调用。"
                          : "本轮未生成文字回答。上方保留了思考过程与工具调用。"}
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    {entry.reasoning && entry.reasoning.trim().length > 0 && (
                      <ReasoningBlock
                        text={entry.reasoning}
                        streaming={
                          entry.streaming &&
                          entry.content.length === 0 &&
                          entry.tools.length === 0 &&
                          entry.diffs.length === 0
                        }
                        elapsedSec={elapsedSec}
                      />
                    )}

                    {entry.tools.map((tool) =>
                      isTodoTool(tool.toolName) ? (
                        <TodoCard key={tool.callId} part={tool} />
                      ) : isQuestionTool(tool.toolName) ? (
                        pendingForm && tool.status === "running" ? null : (
                          <QuestionCard key={tool.callId} part={tool} />
                        )
                      ) : (
                        <ToolCallRow key={tool.callId} tool={tool} />
                      ),
                    )}

                    <DiffChips
                      diffs={entry.diffs}
                      entryId={entry.id}
                      onInspectDiff={onInspectDiff}
                    />

                    {entry.streaming &&
                      entry.content.length === 0 &&
                      !(entry.reasoning && entry.reasoning.trim().length > 0) &&
                      entry.tools.length === 0 &&
                      entry.diffs.length === 0 && <ThinkingDots label="正在思考…" />}

                    {entry.content.length > 0 && (
                      <div className="claude-streamdown">
                        <StreamdownErrorBoundary content={entry.content}>
                          <Streamdown
                            mode={entry.streaming ? "streaming" : "static"}
                            isAnimating={entry.streaming}
                            caret="block"
                            plugins={STREAMDOWN_PLUGINS}
                            shikiTheme={STREAMDOWN_SHIKI_THEME}
                            controls={STREAMDOWN_CONTROLS}
                            components={STREAMDOWN_COMPONENTS}
                            mermaid={STREAMDOWN_MERMAID}
                          >
                            {entry.content}
                          </Streamdown>
                        </StreamdownErrorBoundary>
                      </div>
                    )}
                  </>
                )}

                {entry.error && (
                  <div className="mt-2 flex items-start justify-between gap-3 rounded-xl border border-crimson/35 bg-crimson/8 px-3.5 py-2.5 text-xs text-crimson">
                    <span className="min-w-0 break-words leading-relaxed">
                      <strong className="mr-1.5 font-semibold">生成失败</strong>
                      <span className="font-mono">{entry.error}</span>
                    </span>
                    {!isRunning && (
                      <button
                        type="button"
                        onClick={() => onRegenerateMessage(idx)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-crimson/35 px-2 py-0.5 font-medium hover:bg-crimson/12 cursor-pointer"
                      >
                        <RefreshIcon className="h-3 w-3" />
                        重试
                      </button>
                    )}
                  </div>
                )}

                {!entry.streaming && (
                  <div className="mt-2.5 flex flex-col gap-1.5">
                    {/* Actions first (most used), then quiet metadata */}
                    <div className="flex flex-wrap items-center gap-1 opacity-60 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                      {copyText.length > 0 && <CopyButton text={copyText} />}
                      <IconActionButton
                        label="重做"
                        disabled={isRunning}
                        onClick={() => onRegenerateMessage(idx)}
                      >
                        <RefreshIcon className="h-3.5 w-3.5" />
                      </IconActionButton>
                      <span className="ml-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px] text-ink-dim">
                        <span className={entry.mode === "code" ? "text-amber" : "text-terracotta"}>
                          {entry.mode === "code" ? "Code" : "Chat"}
                        </span>
                        {entry.modelId && <span>· {shortModel(entry.modelId)}</span>}
                        {elapsedSec && <span>· {elapsedSec}</span>}
                        {entry.usage &&
                          entry.usage.promptTokens + entry.usage.completionTokens > 0 && (
                            <span>
                              · {(entry.usage.promptTokens + entry.usage.completionTokens).toLocaleString()} tok
                            </span>
                          )}
                        <span>· {formatClock(entry.createdAt, entry.completedAtMs)}</span>
                      </span>
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* OpenCode question lives inside the conversation, not as a popup */}
        {pendingForm && (
          <div className="flex gap-3.5">
            <div className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center text-amber">
              <ChatIcon className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <FormBanner
                form={pendingForm}
                onReply={(formId, answer) => onReplyForm?.(formId, answer)}
                onCancel={(formId) => onCancelForm?.(formId)}
              />
            </div>
          </div>
        )}
      </div>
    </div>
    {showJump && (
      <button
        type="button"
        onClick={jumpToBottom}
        aria-label="滚动到底部"
        className="absolute bottom-3 left-1/2 z-20 flex h-8 w-8 -translate-x-1/2 items-center justify-center rounded-full border border-border bg-surface text-ink-muted shadow-lg transition-colors hover:text-ink cursor-pointer"
      >
        <ChevronDownIcon className="h-4 w-4" />
      </button>
    )}
    </div>
  );
}
